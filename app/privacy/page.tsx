import type { Metadata } from 'next'
import Link from 'next/link'
import { verifyCjSellerIdentity } from '@/lib/fulfillment/cj-seller-identity'

export const metadata: Metadata = {
  title: 'Privacy Policy | FreeTrust',
  description: 'Privacy Policy for Airpal Technology Limited, company no. 772361, trading as FreeTrust.',
}

const sections = [
  {
    id: 'who-we-are',
    title: '1. Who We Are',
    content: (
      <>
        <p>
          Airpal Technology Limited (company number 772361), trading as FreeTrust (&ldquo;we&rdquo;, &ldquo;us&rdquo;, or &ldquo;our&rdquo;), is the Irish company operating this trust-based platform for
          freelancers, gig workers, and community members to connect, sell services and products, attend
          events, and manage their work.
        </p>
        <p className="mt-3">
          If you have any questions about this Privacy Policy, please contact us at{' '}
          <a href="mailto:hello@freetrust.co" className="text-[var(--ft-accent)] hover:underline">
            hello@freetrust.co
          </a>
          .
        </p>
      </>
    ),
  },
  {
    id: 'data-we-collect',
    title: '2. Data We Collect',
    content: (
      <>
        <p>We collect the following categories of personal data:</p>
        <ul className="mt-3 space-y-2 list-none">
          {[
            ['Account & Profile Information', 'Your name, email address, profile photo, bio, location, and any other information you provide when creating or updating your FreeTrust profile.'],
            ['Gig & Listing Data', 'Details of services, products, or gigs you list on the platform, including descriptions, pricing, and availability.'],
            ['Order & Transaction Data', 'Records of purchases, bookings, and transactions made on or through FreeTrust, including the delivery name, address, contact details, and customs information needed to fulfil an order.'],
            ['Event Data', 'Events you create, attend, or express interest in on the platform.'],
            ['Calendar Data', 'If you connect your Google Calendar, we access your calendar to sync your FreeTrust gigs, events, and reminders. See Section 4 for full details.'],
            ['Usage Data', 'Information about how you use FreeTrust, including pages visited, features used, and interactions with other users.'],
            ['Device & Technical Data', 'IP address, browser type, operating system, and device identifiers collected automatically when you access our platform.'],
          ].map(([label, desc]) => (
            <li key={label} className="pl-4 border-l-2 border-[var(--ft-accent)]">
              <span className="text-white font-medium">{label}:</span>{' '}
              <span className="text-[var(--ft-text-secondary)]">{desc}</span>
            </li>
          ))}
        </ul>
      </>
    ),
  },
  {
    id: 'how-we-use',
    title: '3. How We Use Your Data',
    content: (
      <>
        <p>We use your personal data to:</p>
        <ul className="mt-3 space-y-2 list-disc list-inside text-[var(--ft-text-secondary)]">
          <li>Provide, operate, and improve the FreeTrust platform</li>
          <li>Process transactions and fulfil orders</li>
          <li>Share the minimum order and delivery details needed with suppliers and carriers to dispatch and deliver supplier-fulfilled products</li>
          <li>Display your profile and listings to other members</li>
          <li>Send you notifications about your account, orders, and events</li>
          <li>Sync your FreeTrust activities with your connected Google Calendar (if enabled)</li>
          <li>Ensure platform safety and prevent fraud or abuse</li>
          <li>Comply with legal obligations</li>
        </ul>
        <p className="mt-3">
          Our legal basis for processing your data is primarily the performance of our contract with you
          (providing the FreeTrust service), your consent (for optional features such as Google Calendar
          sync), and our legitimate interests in operating and improving our platform.
        </p>
      </>
    ),
  },
  {
    id: 'google-calendar',
    title: '4. Google Calendar Integration',
    content: (
      <>
        <p>
          FreeTrust offers an optional Google Calendar integration. If you choose to connect your Google
          Calendar account, the following applies:
        </p>
        <ul className="mt-3 space-y-2 list-disc list-inside text-[var(--ft-text-secondary)]">
          <li>
            We access your Google Calendar <strong className="text-white">solely</strong> to sync your
            FreeTrust gigs, events, and reminders. This allows you to see your FreeTrust activities
            alongside your personal schedule.
          </li>
          <li>
            We <strong className="text-white">do not share</strong> your Google Calendar data with any
            third parties.
          </li>
          <li>
            We <strong className="text-white">do not sell</strong> your Google Calendar data or use it
            for advertising purposes.
          </li>
          <li>
            Calendar data is processed in accordance with{' '}
            <a
              href="https://developers.google.com/terms/api-services-user-data-policy"
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--ft-accent)] hover:underline"
            >
              Google API Services User Data Policy
            </a>
            , including the Limited Use requirements.
          </li>
          <li>
            You can disconnect your Google Calendar at any time from{' '}
            <strong className="text-white">Settings → Calendar</strong>. Upon disconnection, we will
            delete your stored Google Calendar tokens immediately.
          </li>
        </ul>
        <p className="mt-3 p-3 rounded-xl bg-[var(--ft-accent)]/10 border border-[var(--ft-accent)]/30 text-[var(--ft-text-secondary)]">
          <strong className="text-white">In summary:</strong> We access your Google Calendar solely to
          sync your FreeTrust gigs, events, and reminders. We do not share your calendar data with third
          parties. You can disconnect at any time from Settings → Calendar.
        </p>
      </>
    ),
  },
  {
    id: 'composio-integrations',
    title: '5. Member App Integrations',
    content: (
      <>
        <p>
          FreeTrust lets members optionally connect their own third-party accounts through Composio. Available
          options may include HubSpot, Salesforce, Microsoft 365, WhatsApp, LinkedIn, and Instagram.
        </p>
        <ul className="mt-3 space-y-2 list-disc list-inside text-[var(--ft-text-secondary)]">
          <li>Each connection is initiated by the member from Settings → Integrations.</li>
          <li>FreeTrust stores an encrypted server-side reference to the provider connection, not the member&apos;s app password.</li>
          <li>Connection data is scoped to the member who authorised it and is not shared with other FreeTrust members.</li>
          <li>Members can disconnect an app from Settings → Integrations at any time.</li>
        </ul>
        <p className="mt-3 p-3 rounded-xl bg-[var(--ft-accent)]/10 border border-[var(--ft-accent)]/30 text-[var(--ft-text-secondary)]">
          Composio is used as the connection layer for these optional member-authorised workflows. FreeTrust only enables
          supported capabilities after the member completes the provider consent flow.
        </p>
      </>
    ),
  },
  {
    id: 'cookies',
    title: '6. Cookies & Analytics',
    content: (
      <>
        <p>FreeTrust uses essential cookies and optional analytics:</p>
        <ul className="mt-3 space-y-2 list-disc list-inside text-[var(--ft-text-secondary)]">
          <li>Essential cookies keep you signed in, protect the platform, and remember required preferences.</li>
          <li>Optional analytics measure profile, service, product, and post views and interactions so we can understand usage and provide insights.</li>
        </ul>
        <p className="mt-3">
          Optional analytics are off unless you choose to allow them. Signed-in members&apos; choice is
          saved to their account; signed-out visitors&apos; choice is saved in this browser. You can change
          or withdraw your choice at any time from <strong className="text-white">Settings → Privacy</strong>
          {' '}or the <strong className="text-white">Cookie preferences</strong> link in the site footer.
          A withdrawal stops future optional analytics writes; it does not automatically delete records
          collected before the change.
        </p>
        <p className="mt-3">
          Profile visitor identity is a separate preference: the &ldquo;Keep my profile visits anonymous&rdquo;
          setting controls whether your name is attached to eligible profile-visitor history. It does not
          enable or disable optional analytics. Profile visitor identity history is retained for up to 90 days.
        </p>
      </>
    ),
  },
  {
    id: 'data-sharing',
    title: '7. Data Sharing',
    content: (
      <>
        <p>We do not sell your personal data. We may share your data with:</p>
        <ul className="mt-3 space-y-2 list-disc list-inside text-[var(--ft-text-secondary)]">
          <li>
            <strong className="text-white">Service providers</strong> who help us operate the platform
            (e.g. hosting, payment processing, email delivery) — under strict data processing agreements.
          </li>
          <li>
            <strong className="text-white">Fulfilment suppliers and carriers</strong> — when you buy a
            product identified as supplier-fulfilled, FreeTrust may share your name, delivery address,
            contact details, order reference, item and quantity, and any delivery or customs information
            required for dispatch. This can include CJ Dropshipping and the carrier or logistics partners
            used for that order. Payment-card details are handled by our payment processor and are not
            sent to the fulfilment supplier. Depending on the fulfilment route, delivery details may be
            processed outside Ireland or the EEA; where applicable, FreeTrust will use the transfer
            safeguards required by data-protection law.
          </li>
          <li>
            <strong className="text-white">Other FreeTrust members</strong> — profile information and
            listings you make public are visible to other users on the platform.
          </li>
          <li>
            <strong className="text-white">Law enforcement or regulators</strong> — where required by
            applicable law or to protect the rights and safety of our users.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'data-retention',
    title: '8. Data Retention',
    content: (
      <p>
        We retain your personal data for as long as your account is active or as needed to provide our
        services. If you delete your account, we will delete or anonymise your personal data within 30
        days, except where we are required to retain it for legal or regulatory reasons (e.g. financial
        records may be retained for up to 7 years in accordance with Irish law).
      </p>
    ),
  },
  {
    id: 'your-rights',
    title: '9. Your Rights',
    content: (
      <>
        <p>Under applicable data protection law (including GDPR), you have the right to:</p>
        <ul className="mt-3 space-y-2 list-disc list-inside text-[var(--ft-text-secondary)]">
          <li><strong className="text-white">Access</strong> — request a copy of the personal data we hold about you</li>
          <li><strong className="text-white">Rectification</strong> — request correction of inaccurate data</li>
          <li><strong className="text-white">Erasure</strong> — request deletion of your data (&ldquo;right to be forgotten&rdquo;)</li>
          <li><strong className="text-white">Portability</strong> — receive your data in a structured, machine-readable format</li>
          <li><strong className="text-white">Objection</strong> — object to certain types of processing</li>
          <li><strong className="text-white">Restriction</strong> — request that we restrict processing of your data</li>
          <li><strong className="text-white">Withdraw consent</strong> — at any time, for processing based on consent (e.g. Google Calendar sync)</li>
        </ul>
        <p className="mt-3">
          To exercise any of these rights, please contact us at{' '}
          <a href="mailto:hello@freetrust.co" className="text-[var(--ft-accent)] hover:underline">
            hello@freetrust.co
          </a>
          . We will respond within 30 days.
        </p>
      </>
    ),
  },
  {
    id: 'security',
    title: '10. Security',
    content: (
      <p>
        We implement appropriate technical and organisational measures to protect your personal data
        against unauthorised access, alteration, disclosure, or destruction. All data is transmitted
        over HTTPS and stored on secure, access-controlled servers. However, no method of transmission
        over the internet is 100% secure, and we cannot guarantee absolute security.
      </p>
    ),
  },
  {
    id: 'changes',
    title: '11. Changes to This Policy',
    content: (
      <p>
        We may update this Privacy Policy from time to time. When we make significant changes, we will
        notify you by email or by displaying a notice on the platform. The &ldquo;Last updated&rdquo; date at the
        top of this page reflects the most recent revision. Continued use of FreeTrust after changes
        are posted constitutes your acceptance of the updated policy.
      </p>
    ),
  },
  {
    id: 'contact',
    title: '11. Contact Us',
    content: (
      <>
        <p>If you have any questions, concerns, or requests regarding this Privacy Policy, please contact:</p>
        <div className="mt-3 p-4 rounded-xl bg-[var(--ft-surface)] border border-[var(--ft-surface)]">
          <p className="text-white font-semibold">Airpal Technology Limited trading as FreeTrust</p>
          <p className="text-[var(--ft-text-secondary)]">Company number 772361</p>
          <p className="mt-2">
            <a href="mailto:hello@freetrust.co" className="text-[var(--ft-accent)] hover:underline">
              hello@freetrust.co
            </a>
          </p>
          <p className="text-[var(--ft-text-secondary)] mt-1">Republic of Ireland</p>
        </div>
      </>
    ),
  },
]

export default async function PrivacyPage() {
  const verifiedSellerIdentity = await verifyCjSellerIdentity()

  return (
    <div className="ft-policy-page">
      <div className="ft-policy-wrap">
        <section className="ft-policy-hero">
          <Link href="/" className="ft-policy-back">← Back to FreeTrust</Link>
          <div className="ft-policy-eyebrow">
            🔒 Privacy
          </div>
          <h1>Privacy Policy</h1>
          <p className="ft-policy-subtitle">
            How FreeTrust collects, uses and protects personal data while you use the community economy platform.
          </p>
          <p className="ft-policy-meta">
            Last updated: November 2026 &nbsp;·&nbsp; Airpal Technology Limited trading as FreeTrust
          </p>
          <div className="ft-policy-actions">
            <Link href="/safety" className="ft-policy-btn">Trust &amp; Safety</Link>
            <Link href="/terms" className="ft-policy-btn">Terms of Service</Link>
            <Link href="/register" className="ft-policy-btn ft-policy-btn-primary">Join FreeTrust safely →</Link>
          </div>
        </section>

        <p className="ft-policy-intro">
          This Privacy Policy explains how Airpal Technology Limited (company number 772361), trading as FreeTrust, collects,
          uses, and protects your personal data when you use our platform at{' '}
          <a href="https://freetrust.co" className="ft-policy-link">
            freetrust.co
          </a>
          . Please read this policy carefully.
        </p>

        <section className="ft-policy-stack">
          {sections.map((section) => (
            <article key={section.id} id={section.id} className="ft-policy-card">
              <h2>{section.title}</h2>
              <div className="ft-policy-content">{section.content}</div>
              {section.id === 'contact' ? (
                <p className="ft-policy-content mt-3">
                  <strong className="text-white">Registered office:</strong>{' '}
                  {verifiedSellerIdentity?.registeredAddress
                    ?? 'The current registered office could not be verified against the official CRO record. Please contact hello@freetrust.co.'}
                </p>
              ) : null}
            </article>
          ))}
        </section>

        <footer className="ft-policy-footer">
          <p>© 2026 FreeTrust · Airpal Technology Limited (company no. 772361)</p>
          <div className="ft-policy-footer-links">
            <Link href="/terms" className="ft-policy-link">Terms of Service</Link>
            <Link href="/safety" className="ft-policy-link">Trust &amp; Safety</Link>
            <Link href="/" className="ft-policy-link">Home</Link>
          </div>
        </footer>
      </div>
    </div>
  )
}
