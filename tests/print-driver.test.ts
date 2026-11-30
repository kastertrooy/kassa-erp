import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  CupsEscPosDriver,
  PrintOutcomeUncertainError,
  WINDOWS_RAW_PRINT_SCRIPT,
  WindowsSpoolerEscPosDriver,
  createPrintDriver,
} from '../src/modules/print/driver';
import { renderReceipt, type ReceiptData } from '../src/modules/print/receipt';

const receipt: ReceiptData = {
  number: 'A-000001',
  createdAt: '2026-11-30T10:00:00.000Z',
  cashier: 'Кассир',
  customer: '',
  storeName: 'Основная точка',
  address: null,
  phone: null,
  subtotal: 1_500_000,
  discountTotal: 0,
  total: 1_500_000,
  paidTotal: 1_500_000,
  debtAmount: 0,
  lines: [{ name: 'Товар', qty: 1000, unit: 'шт', unitPrice: 1_500_000, lineDiscount: 0, lineTotal: 1_500_000 }],
  payments: [{ methodName: 'Наличные', amount: 1_500_000, tendered: null, change: 0 }],
  footer: '',
  lang: 'ru',
  copy: false,
};

interface FakeCall {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  fileBytes: Buffer | null;
}

function fakeSpawn(exitCode: number | 'hang', stderr = '') {
  const calls: FakeCall[] = [];
  const spawnFn = ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    const file = options.env.KASSA_PRINT_FILE;
    calls.push({
      command,
      args,
      env: options.env,
      fileBytes: file && existsSync(file) ? readFileSync(file) : null,
    });
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    if (exitCode !== 'hang') {
      setImmediate(() => {
        if (stderr) child.stderr.write(stderr);
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => child.emit('close', exitCode));
      });
    }
    return child;
  }) as unknown as ConstructorParameters<typeof WindowsSpoolerEscPosDriver>[3];
  return { spawnFn, calls };
}

describe('выбор драйвера печати', () => {
  it('на Windows печатает через спулер, на Linux через CUPS', () => {
    expect(createPrintDriver('XP-Q80AS', 'raster', 'win32')).toBeInstanceOf(WindowsSpoolerEscPosDriver);
    expect(createPrintDriver('XP-Q80AS', 'raster', 'linux')).toBeInstanceOf(CupsEscPosDriver);
  });

  it('принимает имя принтера Windows с пробелами и отклоняет управляющие символы', () => {
    expect(() => createPrintDriver('XP-Q80AS (копия 1)', 'raster', 'win32')).not.toThrow();
    expect(() => createPrintDriver('\\\\SERVER\\XP-Q80AS', 'raster', 'win32')).not.toThrow();
    expect(() => createPrintDriver('XP\nQ80', 'raster', 'win32')).toThrow('printer_name_invalid');
    expect(() => createPrintDriver('', 'raster', 'win32')).toThrow('printer_name_invalid');
  });
});

describe('WindowsSpoolerEscPosDriver', () => {
  it('передаёт байты чека и имя принтера через окружение и удаляет временный файл', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const driver = new WindowsSpoolerEscPosDriver('XP-Q80AS "кавычки"', 'text', 5_000, spawnFn);
    await driver.print(receipt);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.command).toBe('powershell.exe');
    expect(call.args).toContain('-EncodedCommand');
    expect(call.args.join(' ')).not.toContain('XP-Q80AS');
    expect(call.env.KASSA_PRINTER_NAME).toBe('XP-Q80AS "кавычки"');
    expect(call.fileBytes).toEqual(renderReceipt(receipt, 'text'));
    expect(existsSync(call.env.KASSA_PRINT_FILE!)).toBe(false);

    const encoded = call.args[call.args.indexOf('-EncodedCommand') + 1]!;
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(WINDOWS_RAW_PRINT_SCRIPT);
  });

  it('сбой до записи — обычная ошибка, сбой во время записи — исход неизвестен', async () => {
    const before = fakeSpawn(2, 'BEFORE:OpenPrinter: The printer name is invalid.');
    await expect(new WindowsSpoolerEscPosDriver('Нет такого', 'text', 5_000, before.spawnFn).print(receipt))
      .rejects.toThrow(/windows_print_failed \(2\): BEFORE:OpenPrinter/);

    const after = fakeSpawn(3, 'AFTER:WritePrinter: device not ready');
    const error = await new WindowsSpoolerEscPosDriver('XP-Q80AS', 'text', 5_000, after.spawnFn)
      .print(receipt).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrintOutcomeUncertainError);
  });

  it('по тайм-ауту помечает печать как неизвестную', async () => {
    const { spawnFn, calls } = fakeSpawn('hang');
    const error = await new WindowsSpoolerEscPosDriver('XP-Q80AS', 'text', 20, spawnFn)
      .print(receipt).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrintOutcomeUncertainError);
    expect(existsSync(calls[0]!.env.KASSA_PRINT_FILE!)).toBe(false);
  });

  it('скрипт печатает в режиме RAW и не подставляет переменные в C#-код', () => {
    expect(WINDOWS_RAW_PRINT_SCRIPT).toContain('info.pDataType = "RAW"');
    const csharp = WINDOWS_RAW_PRINT_SCRIPT.slice(
      WINDOWS_RAW_PRINT_SCRIPT.indexOf('@"'), WINDOWS_RAW_PRINT_SCRIPT.indexOf('"@'));
    expect(csharp).not.toContain('$');
  });
});
