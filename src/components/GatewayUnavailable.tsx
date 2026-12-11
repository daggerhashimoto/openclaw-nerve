import { cn } from '@/lib/utils';

interface GatewayUnavailableProps {
  /** What the view would hold, in the plural or as a mass noun: "crons", "usage", "skills". */
  what: string;
  className?: string;
}

/**
 * The one way a view the operator opened says the connected gateway does not offer it: set like an
 * empty state (a title and one muted line), never as an error.
 */
export function GatewayUnavailable({ what, className }: GatewayUnavailableProps) {
  return (
    <div role="status" data-gateway-unavailable="" className={cn('space-y-1 px-3 py-4 text-center', className)}>
      <div className="text-[0.867rem] font-medium text-foreground">Not available on this gateway</div>
      <p className="text-[0.8rem] leading-relaxed text-muted-foreground">
        The connected gateway does not offer {what}.
      </p>
    </div>
  );
}
