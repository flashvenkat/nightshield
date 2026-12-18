import { renderSandboxAuditDashboard, renderSandboxAuditHandover } from './sandbox-audit-report.js';

async function main(): Promise<void> {
  const [format, directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length || (format !== 'markdown' && format !== 'html')) throw new Error('Invalid arguments');
  process.stdout.write(await (format === 'markdown' ? renderSandboxAuditHandover(directory) : renderSandboxAuditDashboard(directory)));
}
main().catch(() => { process.stderr.write('Audit report unavailable; reconcile the evidence.\n'); process.exitCode = 1; });
