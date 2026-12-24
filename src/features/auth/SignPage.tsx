import type { ReactNode } from 'react';
import { Wordmark } from '@/components/Wordmark';
import { Lamp } from '@/components/ui/Lamp';

interface SignPageProps {
  title: string;
  /** One sentence under the title. */
  note: ReactNode;
  /** Something is wrong: a red lamp before the title, and the page is announced. */
  failed?: boolean;
  children?: ReactNode;
}

/** The page before the app: the mark, one title, one sentence, and what to do. */
export function SignPage({ title, note, failed = false, children }: SignPageProps) {
  return (
    <div className="paper-ground flex min-h-dvh items-center justify-center pb-[max(2.5rem,env(safe-area-inset-bottom,0px))] pl-[max(1.0667rem,env(safe-area-inset-left,0px))] pr-[max(1.0667rem,env(safe-area-inset-right,0px))] pt-[max(2.5rem,env(safe-area-inset-top,0px))]">
      <div className="sign-page w-full max-w-[28rem]" role={failed ? 'alert' : undefined}>
        <Wordmark still />
        <h1 className="type-heading mt-[1.8667rem] flex items-baseline gap-[0.8rem] text-balance">
          {failed && <Lamp state="error" />}
          {title}
        </h1>
        <p className="type-text mt-[0.2667rem] text-muted-foreground">{note}</p>
        <div className="mt-[1.6rem]">{children}</div>
      </div>
    </div>
  );
}
