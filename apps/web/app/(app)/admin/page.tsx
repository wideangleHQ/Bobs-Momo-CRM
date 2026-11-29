'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faChevronRight,
  faClipboardCheck,
  faIdBadge,
  faRulerCombined,
  faShieldHalved,
  faStore,
  faTags,
  faUserGear,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';
import { EmptyState } from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icons';
import { useCan } from '@/lib/auth';

// Font Awesome Free, solid set (icons CC BY 4.0, code MIT). One family, one
// weight, black by default and brand red on hover, nothing else.
const SECTIONS: ReadonlyArray<{
  href: string;
  permission: string;
  title: string;
  description: string;
  icon: IconDefinition;
}> = [
  {
    href: '/admin/users',
    permission: 'admin.user.read',
    title: 'User Management',
    description: 'Dashboard accounts, positions, individual permissions, outlet access and passwords.',
    icon: faUserGear,
  },
  {
    href: '/admin/positions',
    permission: 'admin.user.assign_role',
    title: 'Positions',
    description: 'Job titles and the baseline permissions each one gives. A user can hold several.',
    icon: faIdBadge,
  },
  {
    href: '/admin/outlets',
    permission: 'admin.outlet.manage',
    title: 'Outlets & Store Locations',
    description: 'Store outlets, department scoping and location details.',
    icon: faStore,
  },
  {
    href: '/admin/categories',
    permission: 'inventory.category.manage',
    title: 'Item Categories',
    description: 'Category structure for inventory items and consumption reports.',
    icon: faTags,
  },
  {
    href: '/admin/units',
    permission: 'inventory.unit.manage',
    title: 'Measurement Units',
    description: 'Units of measure such as KG, PCS and LTR, with their precision.',
    icon: faRulerCombined,
  },
  {
    href: '/tasks/templates',
    permission: 'task.template.manage',
    title: 'Checklist Templates',
    description: 'Recurring checklists for opening, hygiene and kitchen closing.',
    icon: faClipboardCheck,
  },
  {
    href: '/admin/audit-log',
    permission: 'admin.audit.read',
    title: 'System Audit Log',
    description: 'Append-only record of sign-ins and every critical data change.',
    icon: faShieldHalved,
  },
];

export default function AdminIndexPage() {
  const can = useCan();
  const router = useRouter();
  const visible = SECTIONS.filter((section) => can(section.permission));

  const back = () => {
    if (typeof window !== 'undefined' && window.history.length > 1) router.back();
    else router.push('/dashboard');
  };

  return (
    <div className="w-full">
      <header className="flex items-start gap-3 border-b border-zinc-200 pb-5">
        {/* Same back button as the shared PageHeader on every other admin page. */}
        <button
          type="button"
          onClick={back}
          aria-label="Go back"
          title="Go back to last visited page"
          className="-ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] text-[var(--color-text-muted)] transition-all duration-150 hover:bg-[var(--color-surface)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-text)] outline-none focus:outline-none focus-visible:outline-none ring-0 cursor-pointer"
        >
          <Icon name="arrowLeft" className="h-4 w-4" />
        </button>
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-primary)]">Administration</p>
          <h1 className="mt-0.5 text-xl font-semibold tracking-tight text-[#111111] sm:text-2xl">System Administration</h1>
          <p className="mt-1 text-sm text-zinc-600">
            Manage user accounts, organizational structure, inventory configuration and system audit records.
          </p>
        </div>
      </header>

      {visible.length === 0 ? (
        <div className="pt-6">
          <EmptyState
            title="No admin sections for your account"
            description="Administration is limited to the Owner and the Admin. Contact them if you need access."
          />
        </div>
      ) : (
        <nav aria-label="Administration sections" className="pt-6">
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {visible.map((section) => (
              <li key={section.href}>
                <Link
                  href={section.href}
                  className="group relative flex h-full items-start gap-3.5 rounded-md border border-zinc-200 bg-white px-4 py-4 transition-colors duration-150 hover:border-[var(--color-primary)] focus-visible:border-[var(--color-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]/25"
                >
                  <FontAwesomeIcon
                    icon={section.icon}
                    aria-hidden
                    className="mt-0.5 h-[18px] w-[18px] shrink-0 text-[#111111] transition-colors duration-150 group-hover:text-[var(--color-primary)] group-focus-visible:text-[var(--color-primary)]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-semibold leading-5 text-[#111111]">{section.title}</span>
                    <span className="mt-1 block text-[13px] leading-5 text-zinc-600">{section.description}</span>
                  </span>
                  <FontAwesomeIcon
                    icon={faChevronRight}
                    aria-hidden
                    className="mt-1 h-3 w-3 shrink-0 text-zinc-300 transition-all duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--color-primary)] group-focus-visible:text-[var(--color-primary)]"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
