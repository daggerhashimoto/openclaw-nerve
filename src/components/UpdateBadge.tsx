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
            <DialogTitle>Nerve v{versionInfo.latest} is ready</DialogTitle>
            <DialogDescription>
              This is v{versionInfo.current}, in <span className="type-mono break-all">{versionInfo.projectDir}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-[1.0667rem]">
            <div>
              <p className="type-text mb-[0.5333rem]">Run this in a terminal, or give it to an agent.</p>
              <pre className="surface-code select-all whitespace-pre-wrap break-all px-[0.9333rem] py-[0.6667rem]">{updateCommand}</pre>
            </div>
            <div className="type-small">
              {unit ? (
                <>
                  <p>It fetches the release and builds it. Nerve runs as a system service, so sudo restarts it afterwards and may ask for your password.</p>
                  <p>If the build fails, Nerve goes back to this version and is not restarted.</p>
                </>
              ) : (
                <>
                  <p>It fetches the release, builds it, restarts Nerve and checks that it runs.</p>
                  <p>If one of these fails, Nerve goes back to this version.</p>
                </>
              )}
            </div>
            <div>
              <p className="type-text mb-[0.5333rem]">Other ways</p>
              <pre className="surface-code whitespace-pre-wrap break-words px-[0.9333rem] py-[0.6667rem]">
{`# See what it would do
${dryRunCommand}

# Stay on this one version
${pinVersionCommand}

# Read more
${docsCommand}`}
              </pre>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
