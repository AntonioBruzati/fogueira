import { execFile } from 'node:child_process';
import { join } from 'node:path';

const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Aplicativos da Microsoft Store ficam dentro de uma moldura de outro processo (ApplicationFrameHost);
// quem toca o som é o dono da janela interna.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Fogueira -Name Janela -MemberDefinition @'
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr janela, out uint processo);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr pai, IntPtr depois, string classe, string titulo);
'@
$moldura = @(Get-Process ApplicationFrameHost -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
foreach ($numero in $env:FOGUEIRA_JANELAS.Split(',')) {
  $janela = [IntPtr][long]$numero
  $processo = [uint32]0
  [void][Fogueira.Janela]::GetWindowThreadProcessId($janela, [ref]$processo)
  if ($moldura -contains $processo) {
    $interna = [Fogueira.Janela]::FindWindowEx($janela, [IntPtr]::Zero, 'Windows.UI.Core.CoreWindow', [NullString]::Value)
    $processo = [uint32]0
    if ($interna -ne [IntPtr]::Zero) { [void][Fogueira.Janela]::GetWindowThreadProcessId($interna, [ref]$processo) }
  }
  "$numero=$processo"
}`;

const handle = (sourceId) => sourceId.match(/^window:(\d+):/)?.[1];

/** Descobre de qual processo é cada janela. Se o Windows não deixar, devolve um mapa vazio. */
export function windowProcesses(sourceIds) {
  const handles = sourceIds.map(handle).filter(Boolean);
  if (process.platform !== 'win32' || !handles.length) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      windowsHide: true, timeout: 8000, env: { ...process.env, FOGUEIRA_JANELAS: handles.join(',') },
    }, (err, out) => {
      if (err) console.error('Não descobri o processo das janelas:', err.message);
      resolve(new Map([...String(out).matchAll(/^(\d+)=(\d+)\s*$/gm)].map((match) => [match[1], Number(match[2])])));
    });
  });
}

/**
 * De onde vem o som: 'auto' usa só o programa da janela, ou o PC todo se for uma tela.
 * O pedido da página (restrictOwnAudio) tira do som do PC as vozes que a própria Fogueira toca.
 */
export function soundFor(sourceId, mode, processes) {
  if (mode === 'none') return undefined;
  const owner = processes.get(handle(sourceId));
  if (mode !== 'auto' || !owner || owner === process.pid) return 'loopback';
  return `applicationLoopback:${owner}`;
}
