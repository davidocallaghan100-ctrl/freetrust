import type { Metadata } from 'next'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import styles from './MemberAdmin.module.css'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Member Admin',
  description: 'Manage your FreeTrust profile, listings, campaigns, analytics, and account settings.',
  robots: { index: false, follow: false },
}

const MEMBER_TOOLS = [
  {
    href: '/profile',
    eyebrow: 'Your presence',
    title: 'Profile',
    description: 'View and update the personal profile other members see.',
    icon: '👤',
  },
  {
    href: '/profile/manage',
    eyebrow: 'Your marketplace',
    title: 'Listings & work',
    description: 'Manage your services, products, Rent & Share items, and jobs.',
    icon: '▤',
  },
  {
    href: '/ads',
    eyebrow: 'Your campaigns',
    title: 'My Ads',
    description: 'Create campaigns, check review status, and see your real ad results.',
    icon: '↗',
  },
  {
    href: '/dashboard/analytics',
    eyebrow: 'Your activity',
    title: 'Analytics Dashboard',
    description: 'Review your profile, listing, post, and community activity.',
    icon: '▥',
  },
  {
    href: '/settings',
    eyebrow: 'Your account',
    title: 'Settings',
    description: 'Manage your profile details, privacy, notifications, and connections.',
    icon: '⚙',
  },
]

export default async function MemberAdminPage() {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  if (error || !user) redirect('/login?redirect=%2Fmember-admin')

  return (
    <main className={styles.page}>
      <div className={styles.wrap}>
        <header className={styles.header}>
          <span className={styles.kicker}><span /> MEMBER WORKSPACE</span>
          <h1>Member Admin</h1>
          <p>Manage your FreeTrust account and the things you create. This workspace is scoped to your own member activity.</p>
        </header>

        <section className={styles.grid} aria-label="Member administration tools">
          {MEMBER_TOOLS.map((tool, index) => (
            <Link key={tool.href} href={tool.href} className={styles.card}>
              <span className={styles.cardIcon} aria-hidden="true">{tool.icon}</span>
              <span className={styles.cardEyebrow}>{tool.eyebrow}</span>
              <strong>{tool.title}</strong>
              <span className={styles.description}>{tool.description}</span>
              <span className={styles.action}>{index === 0 ? 'Open profile' : 'Manage'} <span aria-hidden="true">→</span></span>
            </Link>
          ))}
        </section>
      </div>
    </main>
  )
}
