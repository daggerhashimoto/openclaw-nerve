import { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Lamp } from '@/components/ui/Lamp';

interface VersionCheck {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  projectDir?: string | null;
  /** The systemd system unit Nerve runs under as a user other than root. */
  sudoRestartUnit?: string | null;
}

const CHECK_INTERVAL_MS = 60 * 60 * 1000;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shows an update badge next to the version in the status bar
 * when a newer version of Nerve is available. Clicking it opens
 * a modal with update instructions.
 */
export function UpdateBadge() {
  const [versionInfo, setVersionInfo] = useState<VersionCheck | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    const check = async () => {
      try {
        const res = await fetch('/api/version/check', { signal: ac.signal });
        if (!res.ok) return;
        const data: VersionCheck = await res.json();
        setVersionInfo(data);
      } catch {
        // Silently ignore: aborted or network error
      }
    };
    check();
    const iv = setInterval(check, CHECK_INTERVAL_MS);
    return () => { ac.abort(); clearInterval(iv); };
  }, []);

  if (!versionInfo?.updateAvailable || !versionInfo.latest || !versionInfo.projectDir) return null;

  const quotedProjectDir = shellQuote(versionInfo.projectDir);
  // Only root restarts a system unit, and the updater cannot enter a sudo
  // password, so it skips the restart and sudo restarts Nerve after it.
  const unit = versionInfo.sudoRestartUnit;
  const noRestart = unit ? ' --no-restart' : '';
  const sudoRestart = unit
    ? ` && sudo systemctl restart ${/^[\w.@:-]+$/.test(unit) ? unit : shellQuote(unit)}`
    : '';
  const updateCommand = `cd ${quotedProjectDir} && npm run update -- --yes${noRestart}${sudoRestart}`;
  const dryRunCommand = `cd ${quotedProjectDir} && npm run update -- --dry-run${noRestart}`;
  const pinVersionCommand = `cd ${quotedProjectDir} && npm run update -- --version v${versionInfo.latest} --yes${noRestart}${sudoRestart}`;
  const docsCommand = `cd ${quotedProjectDir} && cat docs/UPDATING.md`;

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="reach focus-inside inline-flex cursor-pointer items-center gap-[0.5333rem] rounded-[0.2667rem] px-[0.2667rem] text-foreground hover:text-heading"
        title={`Update available: v${versionInfo.latest}`}
        aria-label={`Update available: version ${versionInfo.latest}. Click for instructions.`}
      >
        <Lamp state="operator" />
        <span>Update</span>
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Update available</DialogTitle>
            <DialogDescription>
              Nerve <span className="font-mono text-heading">v{versionInfo.latest}</span> is
              available. You're running <span className="font-mono text-muted-foreground">v{versionInfo.current}</span>.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div>
              <p className="type-small mb-1">Project directory</p>
              <pre className="surface-code px-[0.9333rem] py-[0.6667rem] select-all whitespace-pre-wrap break-all">
                {versionInfo.projectDir}
              </pre>
            </div>
            <div>
              <p className="type-small mb-2">
                Copy and paste this into your OpenClaw session or terminal:
              </p>
              <pre className="surface-code px-[0.9333rem] py-[0.6667rem] select-all whitespace-pre-wrap break-all">
                {updateCommand}
              </pre>
            </div>
            <div className="type-small space-y-1">
              {unit ? (
                <>
                  <p>
                    This will fetch the latest release and rebuild. Nerve runs as a system service, so sudo
                    restarts it afterwards and may ask for your password.
                  </p>
                  <p>If the build fails, Nerve rolls back to your current version and skips the restart.</p>
                </>
              ) : (
                <>
                  <p>This will fetch the latest release, rebuild, restart, and verify health.</p>
                  <p>If the build, restart or health check fails, Nerve rolls back to your current version.</p>
                </>
              )}
            </div>
            <div>
              <p className="type-small mb-1">Other options:</p>
              <pre className="surface-code px-[0.9333rem] py-[0.6667rem] whitespace-pre-wrap">
{`# Preview first
${dryRunCommand}

# Pin to a specific version
${pinVersionCommand}

# See full docs
${docsCommand}`}
              </pre>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
