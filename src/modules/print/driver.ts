import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReceiptData, ReceiptMode } from './receipt';
import { renderReceipt } from './receipt';

export interface PrintDriver {
  print(receipt: ReceiptData): Promise<void>;
}

export class PrintOutcomeUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrintOutcomeUncertainError';
  }
}

export class CupsEscPosDriver implements PrintDriver {
  constructor(
    private readonly printerName: string,
    private readonly mode: ReceiptMode = 'raster',
    private readonly timeoutMs = 60_000,
  ) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(printerName)) {
      throw new TypeError('printer_name_invalid');
    }
  }

  async print(receipt: ReceiptData): Promise<void> {
    const bytes = renderReceipt(receipt, this.mode);
    await new Promise<void>((resolve, reject) => {
      const child = spawn('lp', ['-d', this.printerName, '-o', 'raw', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        child.kill('SIGTERM');
        finish(new PrintOutcomeUncertainError('cups_print_timeout'));
      }, this.timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', (error) => finish(new Error(`cups_spawn_failed: ${error.message}`)));
      child.once('close', (code) => {
        if (code === 0) finish();
        else finish(new Error(`cups_print_failed (${code ?? 'signal'}): ${(stderr || stdout).trim() || 'unknown error'}`));
      });
      child.stdin.once('error', (error) =>
        finish(new PrintOutcomeUncertainError(`cups_stdin_failed: ${error.message}`)));
      child.stdin.end(bytes);
    });
  }
}

type SpawnFn = typeof spawn;

/**
 * PowerShell-скрипт печати через спулер Windows в режиме RAW (winspool.drv).
 * Имя принтера и путь к файлу передаются через переменные окружения, а не в тексте команды,
 * поэтому кавычки и пробелы в имени принтера не ломают и не подменяют команду.
 * Код выхода 2 — задание не дошло до принтера; 3 — сбой после начала записи (исход неизвестен).
 */
export const WINDOWS_RAW_PRINT_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class KassaRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DocInfo1 { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr handle);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int StartDocPrinter(IntPtr handle, int level, [In] DocInfo1 info);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr handle, byte[] data, int length, out int written);
  static Exception Fail(string stage, string call) {
    return new Exception(stage + ":" + call + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
  }
  public static void Print(string printer, byte[] data) {
    IntPtr handle;
    if (!OpenPrinter(printer, out handle, IntPtr.Zero)) throw Fail("BEFORE", "OpenPrinter");
    try {
      DocInfo1 info = new DocInfo1();
      info.pDocName = "Kassa receipt";
      info.pDataType = "RAW";
      if (StartDocPrinter(handle, 1, info) == 0) throw Fail("BEFORE", "StartDocPrinter");
      try {
        if (!StartPagePrinter(handle)) throw Fail("BEFORE", "StartPagePrinter");
        int written;
        if (!WritePrinter(handle, data, data.Length, out written)) throw Fail("AFTER", "WritePrinter");
        if (written != data.Length) throw new Exception("AFTER:WritePrinter: partial write");
        if (!EndPagePrinter(handle)) throw Fail("AFTER", "EndPagePrinter");
      } finally {
        EndDocPrinter(handle);
      }
    } finally {
      ClosePrinter(handle);
    }
  }
}
"@
try {
  [KassaRawPrinter]::Print($env:KASSA_PRINTER_NAME, [IO.File]::ReadAllBytes($env:KASSA_PRINT_FILE))
} catch {
  $message = $_.Exception.GetBaseException().Message
  [Console]::Error.WriteLine($message)
  if ($message.StartsWith('AFTER:')) { exit 3 }
  exit 2
}
exit 0
`;

/** Печать raw ESC/POS через спулер Windows: принтер установлен в Windows, имя как в «Принтеры и сканеры». */
export class WindowsSpoolerEscPosDriver implements PrintDriver {
  constructor(
    private readonly printerName: string,
    private readonly mode: ReceiptMode = 'raster',
    private readonly timeoutMs = 60_000,
    private readonly spawnFn: SpawnFn = spawn,
  ) {
    if (printerName.length < 1 || printerName.length > 256 || /[\u0000-\u001f\u007f]/.test(printerName)) {
      throw new TypeError('printer_name_invalid');
    }
  }

  async print(receipt: ReceiptData): Promise<void> {
    const bytes = renderReceipt(receipt, this.mode);
    const dir = mkdtempSync(join(tmpdir(), 'kassa-print-'));
    const file = join(dir, 'receipt.bin');
    try {
      writeFileSync(file, bytes);
      await this.runSpooler(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private runSpooler(file: string): Promise<void> {
    const encoded = Buffer.from(WINDOWS_RAW_PRINT_SCRIPT, 'utf16le').toString('base64');
    return new Promise<void>((resolve, reject) => {
      const child = this.spawnFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, KASSA_PRINTER_NAME: this.printerName, KASSA_PRINT_FILE: file },
        },
      );
      let output = '';
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        child.kill();
        finish(new PrintOutcomeUncertainError('windows_print_timeout'));
      }, this.timeoutMs);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => { output += chunk; });
      child.stderr?.on('data', (chunk: string) => { output += chunk; });
      child.once('error', (error) => finish(new Error(`windows_spawn_failed: ${error.message}`)));
      child.once('close', (code) => {
        const details = output.trim() || 'unknown error';
        if (code === 0) finish();
        else if (code === 3) finish(new PrintOutcomeUncertainError(`windows_print_uncertain: ${details}`));
        else finish(new Error(`windows_print_failed (${code ?? 'signal'}): ${details}`));
      });
    });
  }
}

/** Драйвер по ОС главного ПК: Windows — спулер в режиме RAW, Linux — CUPS `lp -o raw`. */
export function createPrintDriver(
  printerName: string,
  mode: ReceiptMode,
  platform: NodeJS.Platform = process.platform,
): PrintDriver {
  return platform === 'win32'
    ? new WindowsSpoolerEscPosDriver(printerName, mode)
    : new CupsEscPosDriver(printerName, mode);
}
