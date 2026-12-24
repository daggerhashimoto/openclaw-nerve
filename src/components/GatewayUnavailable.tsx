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
    <div role="status" data-gateway-unavailable="" className={cn('px-[1.0667rem] py-[1.0667rem] text-center', className)}>
      <p className="type-title">Not available on this gateway</p>
      <p className="type-small">The gateway you are connected to does not offer {what}.</p>
    </div>
  );
}
