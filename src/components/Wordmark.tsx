import NerveLogo from './NerveLogo';

/** The lockup: the mark in its own orange and the name in Plex Mono. `still` rests the mark. */
export function Wordmark({ still = false }: { still?: boolean }) {
  return (
    <span className="nerve-wordmark">
      <NerveLogo size={22} static={still} />
      <span className="nerve-wordmark-name">nerve</span>
    </span>
  );
}
