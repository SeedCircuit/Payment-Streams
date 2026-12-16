/**
 * Sidebar — Canton Streams left-rail navigation.
 *
 * Reads identity from the active wallet session and badges Inbox with
 * active incoming streams visible to the connected party.
 */
import { useState, type CSSProperties } from 'react';
import { NavLink, useLocation } from 'react-router';
import { Icons } from '../primitives/Icons.js';
import { Avatar } from '../primitives/Avatar.js';
import { Copyable } from '../primitives/Copyable.js';
import { useAuth } from '../../store/auth.js';
import { useFeatures, type ProxyFeature } from '../../hooks/useFeatures.js';
import { useStreamsV1 } from '../../hooks/useStreams.js';
import { useAwaitingAuthorization } from '../../hooks/useDistributions.js';

interface NavItem {
  readonly route: string;
  readonly label: string;
  readonly feature?: ProxyFeature;
  readonly icon: keyof typeof Icons;
  readonly badgeKey?: 'inbox';
  readonly divider?: false;
}
interface NavDivider {
  readonly divider: true;
}
type NavEntry = NavItem | NavDivider;

// Kept intentionally short — just the core flows a person needs. Create folds
// into the "New" buttons on Streams/Vault; the operator surfaces (Flows, Batch,
// Policies, Executor, Logs) keep their routes for deep-links but are off the rail.
const NAV: ReadonlyArray<NavEntry> = [
  { route: '/', label: 'Dashboard', icon: 'Dashboard' },
  { route: '/streams', label: 'Streams', icon: 'Stream' },
  { route: '/distributions', label: 'Batch streams', icon: 'Layers', feature: 'distributions' },
  { route: '/v1/escrows', label: 'Vault', icon: 'Lock', feature: 'vault' },
  { route: '/inbox', label: 'Inbox', icon: 'Inbox', badgeKey: 'inbox', feature: 'inbox' },
  { divider: true },
  { route: '/settings', label: 'Settings', icon: 'Settings' },
];

export function Sidebar() {
  const location = useLocation();
  const auth = useAuth();
  const features = useFeatures();
  const [mobileOpen, setMobileOpen] = useState(false);

  // Inbox badge = number of INCOMING streams where this party is the recipient
  // (active, i.e. not stopped) — so a notification shows whenever there's an
  // incoming stream, matching what the Inbox lists. Open offers awaiting
  // acceptance are highlighted inside the Inbox.
  const v1 = useStreamsV1();
  const invitations = useAwaitingAuthorization(auth.party);
  const pendingCount = auth.party
    ? (v1.data ?? []).filter(
        (s) => s.agreement.recipientParty === auth.party && s.agreement.status !== 'stopped',
      ).length + invitations.length
    : 0;

  return (
    <>
      {/* Mobile hamburger button */}
      <button
        onClick={() => setMobileOpen(true)}
        aria-label="Open navigation"
        className="cc-mobile-hamburger"
        style={mobileHamburgerStyle}
      >
        <Icons.More size={20} />
      </button>

      {/* Backdrop for mobile */}
      {mobileOpen && (
        <div onClick={() => setMobileOpen(false)} style={mobileBackdropStyle} />
      )}

      <aside
        className={mobileOpen ? 'cc-sidebar cc-sidebar--open' : 'cc-sidebar'}
        style={sidebarStyle(mobileOpen)}
      >
        {/* Brand */}
        <div style={brandStyle}>
          <Icons.Logo size={26} />
          <span style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-0.01em' }}>
            CC Streams
          </span>
        </div>

        <div style={{ height: 1, background: 'var(--line)', marginBottom: 8 }} />

        <nav style={navStyle}>
          {NAV.map((item, i) => {
            if ('divider' in item && item.divider) {
              return (
                <div
                  key={`div-${i}`}
                  style={{
                    height: 1,
                    background: 'var(--line)',
                    margin: '8px 6px',
                  }}
                />
              );
            }
            const navItem = item as NavItem;
            if (navItem.feature && !features.isEnabled(navItem.feature)) return null;
            const Icon = Icons[navItem.icon];
            const p = location.pathname;
            const isActive =
              p === navItem.route ||
              // "Streams" now subsumes the detail routes AND creating a stream
              // (the "New" buttons), so keep it lit across all of them.
              (navItem.route === '/streams' &&
                (p.startsWith('/streams/') ||
                  p.startsWith('/v1/streams') ||
                  p.startsWith('/reserved/') ||
                  p === '/create' ||
                  p.startsWith('/v1/create')));
            const badge =
              navItem.badgeKey === 'inbox' && pendingCount > 0 ? pendingCount : null;
            return (
              <NavLink
                key={navItem.route}
                to={navItem.route}
                end={navItem.route === '/'}
                onClick={() => setMobileOpen(false)}
                style={({ isActive: rrActive }) =>
                  navLinkStyle(rrActive || isActive)
                }
              >
                {({ isActive: rrActive }) => (
                  <>
                    {(rrActive || isActive) && <span style={activeBarStyle} />}
                    <Icon size={15} />
                    <span style={{ flex: 1 }}>{navItem.label}</span>
                    {badge !== null && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 10,
                          fontWeight: 600,
                          background: 'var(--warn-soft)',
                          color: 'var(--warn)',
                          padding: '1px 6px',
                          borderRadius: 999,
                        }}
                      >
                        {badge}
                      </span>
                    )}
                  </>
                )}
              </NavLink>
            );
          })}
        </nav>

        {/* Identity card — real auth state, no mock */}
        <div style={identityCardStyle}>
          <div
            style={{
              fontSize: 9.5,
              color: 'var(--fg-4)',
              textTransform: 'uppercase',
              letterSpacing: '0.1em',
              marginBottom: 8,
            }}
          >
            Signed in as
          </div>
          {auth.isAuthenticated && auth.party ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Avatar
                  identity={{ name: auth.party.split('::')[0] }}
                  size={30}
                />
                <div style={{ minWidth: 0, flex: 1, marginLeft: -6 }}>
                  {/* Click to copy the FULL party id (prefix::fingerprint); the
                     card only has room for the prefix. */}
                  <Copyable
                    value={auth.party}
                    display={auth.party.split('::')[0]}
                    size={12.5}
                    color="var(--fg)"
                    truncate
                  />
                </div>
                <button
                  className="btn-ghost"
                  style={{ padding: 6, borderRadius: 6 }}
                  onClick={auth.clearCredentials}
                  title="Disconnect wallet"
                >
                  <Icons.Power size={14} />
                </button>
              </div>
              <div style={{ height: 1, background: 'var(--line)', margin: '10px 0' }} />
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 10.5,
                  color: 'var(--fg-3)',
                }}
              >
                <span>Wallet</span>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    color: 'var(--accent)',
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      background: 'var(--accent)',
                      borderRadius: '50%',
                    }}
                  />{' '}
                  Connected
                </span>
              </div>
            </>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--fg-4)' }}>
              Not connected · Settings → Connect
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

// ---------------------------------------------------------------------------
// Inline styles — kept here rather than in cc-streams.css because they
// depend on dynamic state (mobileOpen). Static base styles still live in
// cc-streams.css; this layer just applies positioning + transitions.
// ---------------------------------------------------------------------------

const mobileHamburgerStyle: CSSProperties = {
  position: 'fixed',
  top: 14,
  left: 12,
  zIndex: 50,
  padding: 8,
  borderRadius: 8,
  background: 'var(--card)',
  color: 'var(--fg-2)',
  border: '1px solid var(--line-2)',
  display: 'none', // shown via media query in CSS below
};

const mobileBackdropStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 40,
  background: 'rgba(0, 0, 0, 0.5)',
  backdropFilter: 'blur(4px)',
};

function sidebarStyle(_mobileOpen: boolean): CSSProperties {
  return {
    background:
      'linear-gradient(180deg, color-mix(in oklab, var(--card) 80%, transparent) 0%, var(--bg-elev) 100%)',
    borderRight: '1px solid var(--line)',
    display: 'flex',
    flexDirection: 'column',
    padding: '18px 14px',
    position: 'relative',
    height: '100%',
  };
}

const brandStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  padding: '4px 10px 16px',
};

const navStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 1,
  flex: 1,
};

const activeBarStyle: CSSProperties = {
  position: 'absolute',
  left: -14,
  top: 8,
  bottom: 8,
  width: 2,
  background: 'var(--accent)',
  borderRadius: 2,
};

function navLinkStyle(active: boolean): CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 11,
    padding: '8px 10px',
    fontSize: 13,
    fontWeight: 500,
    borderRadius: 8,
    color: active ? 'var(--fg)' : 'var(--fg-3)',
    background: active
      ? 'color-mix(in oklab, var(--accent) 10%, var(--card-2))'
      : 'transparent',
    position: 'relative',
    textAlign: 'left',
    textDecoration: 'none',
    transition: 'background 100ms, color 100ms',
  };
}

const identityCardStyle: CSSProperties = {
  padding: 12,
  background: 'var(--card)',
  border: '1px solid var(--line-2)',
  borderRadius: 12,
};
