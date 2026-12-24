import { useEffect, useRef, useState } from 'react';

/** Whether an element is on screen, or close to it. */
export function useOnScreen<T extends HTMLElement>() {
  const element = useRef<T>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => setSeen(entries.some((entry) => entry.isIntersecting)), { rootMargin: '80px' });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return { element, seen };
}
