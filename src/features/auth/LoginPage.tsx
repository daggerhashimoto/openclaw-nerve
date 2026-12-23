/**
 * The way in: one plate for the password with Sign in on it, and a red lamp on the line that says
 * what went wrong. Enter submits, and the field has the focus from the start.
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { SignPage } from './SignPage';

interface LoginPageProps {
  onLogin: (password: string) => Promise<void>;
  error: string;
  usesGatewayToken?: boolean;
}

export function LoginPage({ onLogin, error, usesGatewayToken }: LoginPageProps) {
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasSubmittingRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (wasSubmittingRef.current && !submitting) {
      inputRef.current?.focus();
    }
    wasSubmittingRef.current = submitting;
  }, [submitting]);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onLogin(password);
    } finally {
      setSubmitting(false);
    }
  }, [password, submitting, onLogin]);

  const canSubmit = !submitting && password.trim().length > 0;

  const name = usesGatewayToken ? 'Gateway token' : 'Password';

  return (
    <SignPage title="Sign in to your agents" note={usesGatewayToken ? 'Use the gateway token of this server.' : 'Use the password of this Nerve server.'}>
      <form
        onSubmit={handleSubmit}
        className="surface-plate flex items-center gap-[0.6667rem] py-[0.5333rem] pl-[0.9333rem] pr-[0.5333rem]"
        data-line="field"
        data-edge={error ? 'error' : undefined}
      >
        <label htmlFor="nerve-password" className="sr-only">{name}</label>
        <input
          ref={inputRef}
          id="nerve-password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={name}
          autoComplete="current-password"
          disabled={submitting}
          spellCheck={false}
          aria-describedby="nerve-password-error"
          className="field-text type-reading self-stretch text-heading"
        />
        <Button variant="main" type="submit" keycap="↵" busy={submitting} disabled={!submitting && !canSubmit}>Sign in</Button>
      </form>
      {/* The line keeps its place, so nothing moves when it has something to say */}
      <div id="nerve-password-error" aria-live="polite" aria-atomic="true" className="type-text flex min-h-[2.1333rem] items-end gap-[0.6667rem] text-red-text">
        {error && <><Lamp state="error" className="mb-[0.2667rem]" /><span>{error}</span></>}
      </div>
    </SignPage>
  );
}
