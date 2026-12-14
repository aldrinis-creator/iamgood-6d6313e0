/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import {
  Body, Container, Head, Heading, Html, Preview, Text, Section, Hr, Button, Link,
} from 'npm:@react-email/components@0.0.22'
import type { TemplateEntry } from './registry.ts'
import type { ReminderStage } from '../subscriptionReminderRules.ts'

const SITE_NAME = 'Check-iN'

interface SubscriptionReminderProps {
  recipientName?: string
  wardName?: string
  isGuardianCopy?: boolean
  stage?: ReminderStage
  planLabel?: string
  expiresAt?: string
  portalUrl?: string
  basicUrl?: string
  premiumUrl?: string
}

const formatIST = (iso?: string) => {
  if (!iso) return ''
  try {
    return (
      new Date(iso).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }) + ' IST'
    )
  } catch {
    return iso
  }
}

function getCopy(props: SubscriptionReminderProps) {
  const { stage = 'trial_2d', planLabel = 'Premium', wardName = 'your ward', isGuardianCopy = false } = props
  const target = isGuardianCopy ? `${wardName}'s` : 'your'
  switch (stage) {
    case 'trial_2d':
      return {
        subject: `Reminder: ${isGuardianCopy ? `${wardName}'s ` : ''}7-day ${SITE_NAME} trial ends in 2 days`,
        heading: isGuardianCopy ? `${wardName}'s free trial ends in 2 days` : 'Your free trial ends in 2 days',
        body: `This is a friendly reminder that ${target} 7-day ${SITE_NAME} Premium trial will end soon. Choose a plan on our web portal so daily check-ins, medication alerts, and guardian notifications continue uninterrupted.`,
        cta: 'Choose a Plan',
      }
    case 'trial_last_day':
      return {
        subject: `Final day: ${isGuardianCopy ? `${wardName}'s ` : ''}${SITE_NAME} trial ends today`,
        heading: isGuardianCopy ? `${wardName}'s free trial ends today` : 'Your free trial ends today',
        body: `${isGuardianCopy ? `${wardName}'s` : 'Your'} 7-day ${SITE_NAME} Premium trial expires today. Select Basic or Premium now to keep all family safety and health features active.`,
        cta: 'Keep Protection Active',
      }
    case 'trial_expired':
      return {
        subject: `${isGuardianCopy ? `${wardName}'s ` : ''}${SITE_NAME} trial has ended — choose a plan to continue`,
        heading: isGuardianCopy ? `${wardName}'s trial has ended` : 'Your free trial has ended',
        body: `${isGuardianCopy ? `${wardName}'s` : 'Your'} 7-day ${SITE_NAME} trial has ended and the account is now on the Free tier (1 guardian, core SOS only). Pick a plan anytime on our web portal to restore full features immediately.`,
        cta: 'Restore Full Features',
      }
    case 'renewal_7d':
      return {
        subject: `Upcoming renewal: ${isGuardianCopy ? `${wardName}'s ` : ''}${SITE_NAME} ${planLabel} plan`,
        heading: isGuardianCopy ? `${wardName}'s ${planLabel} plan renews soon` : `Your ${planLabel} plan expires in 7 days`,
        body: `${isGuardianCopy ? `${wardName}'s` : 'Your'} ${SITE_NAME} ${planLabel} plan expires soon. Renew online in seconds so there is zero gap in safety coverage.`,
        cta: 'Renew Plan',
      }
    case 'renewal_1d':
      return {
        subject: `Action needed: ${isGuardianCopy ? `${wardName}'s ` : ''}${SITE_NAME} ${planLabel} plan expires tomorrow`,
        heading: isGuardianCopy ? `${wardName}'s ${planLabel} plan expires tomorrow` : `Your ${planLabel} plan expires tomorrow`,
        body: `${isGuardianCopy ? `${wardName}'s` : 'Your'} ${SITE_NAME} ${planLabel} plan expires within 24 hours. Complete your renewal on our web portal to keep everything active.`,
        cta: 'Renew Now',
      }
    case 'renewal_expired':
      return {
        subject: `${isGuardianCopy ? `${wardName}'s ` : ''}${SITE_NAME} ${planLabel} plan has expired`,
        heading: isGuardianCopy ? `${wardName}'s ${planLabel} plan expired` : `Your ${planLabel} plan has expired`,
        body: `${isGuardianCopy ? `${wardName}'s` : 'Your'} ${SITE_NAME} ${planLabel} subscription has expired. Renew anytime on our web portal — all saved health records, medications, and guardians remain safely preserved.`,
        cta: 'Reactivate Plan',
      }
  }
}

const SubscriptionReminderEmail = (props: SubscriptionReminderProps) => {
  const {
    recipientName,
    planLabel = 'Premium',
    expiresAt,
    portalUrl = 'https://iamgood.lovable.app/subscription',
    basicUrl = 'https://futurewave.in/pay?plan=basic&billing=monthly',
    premiumUrl = 'https://futurewave.in/pay?plan=premium&billing=monthly',
  } = props
  const copy = getCopy(props)

  return (
    <Html lang="en" dir="ltr">
      <Head />
      <Preview>{copy.subject}</Preview>
      <Body style={main}>
        <Container style={container}>
          <Section style={logoSection}>
            <div style={logoBadge}>C-iN</div>
          </Section>

          <Heading style={h1}>{copy.heading}</Heading>

          <Text style={text}>
            {recipientName ? `Hi ${recipientName},` : 'Hello,'}
          </Text>

          <Text style={text}>{copy.body}</Text>

          <Section style={detailsBox}>
            <Text style={detailsTitle}>Account Summary</Text>
            <Text style={detailRow}><strong>Current Plan:</strong> {planLabel}</Text>
            {expiresAt && (
              <Text style={detailRow}><strong>Validity Date:</strong> {formatIST(expiresAt)}</Text>
            )}
          </Section>

          <Section style={buttonSection}>
            <Button style={button} href={portalUrl}>
              {copy.cta}
            </Button>
          </Section>

          <Section style={planBox}>
            <Text style={planTitle}>Quick Plan Selection (Instant Activation)</Text>
            <Text style={planRow}>
              🛡️ <strong>Basic (₹99/mo or ₹999/yr):</strong> Up to 3 Guardians, Daily Check-iNs, Medication Manager &amp; Medical Vault —{' '}
              <Link href={basicUrl} style={contactLink}>Select Basic →</Link>
            </Text>
            <Text style={planRow}>
              ⭐ <strong>Premium (₹199/mo or ₹1,999/yr):</strong> Up to 5 Guardians, Safe Zones, AI Health Tools &amp; PDF Reports —{' '}
              <Link href={premiumUrl} style={contactLink}>Select Premium →</Link>
            </Text>
            <Text style={planHint}>
              Once payment completes on futurewave.in, your Check-iN iOS &amp; Android app unlocks automatically.
            </Text>
          </Section>

          <Hr style={divider} />

          <Section style={contactBox}>
            <Text style={contactTitle}>{SITE_NAME} Support</Text>
            <Text style={contactRow}>
              📧 Email: <Link href="mailto:checkin_support@futurewave.in" style={contactLink}>checkin_support@futurewave.in</Link>
            </Text>
            <Text style={contactRow}>
              📞 Helpline: <Link href="tel:+917045868482" style={contactLink}>+91 7045868482</Link>
            </Text>
          </Section>

          <Hr style={divider} />

          <Text style={footerText}>
            {SITE_NAME} — Personal Emergency Response System
            <br />
            Future Wave Technologies Pvt. Ltd.
          </Text>
        </Container>
      </Body>
    </Html>
  )
}

export const template = {
  component: SubscriptionReminderEmail,
  subject: (data: SubscriptionReminderProps) => getCopy(data).subject,
  displayName: 'Subscription & trial reminder',
  previewData: {
    recipientName: 'Aldrin',
    wardName: 'Aldrin',
    isGuardianCopy: false,
    stage: 'trial_2d',
    planLabel: 'Premium (Trial)',
    expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    portalUrl: 'https://iamgood.lovable.app/subscription',
    basicUrl: 'https://futurewave.in/pay?plan=basic&billing=monthly',
    premiumUrl: 'https://futurewave.in/pay?plan=premium&billing=monthly',
  },
} satisfies TemplateEntry

const main = { backgroundColor: '#ffffff', fontFamily: 'Arial, sans-serif' }
const container = { padding: '20px 25px', maxWidth: '600px', margin: '0 auto' }
const logoSection: React.CSSProperties = { textAlign: 'center' as const, marginBottom: '24px' }
const logoBadge: React.CSSProperties = {
  display: 'inline-block', width: '60px', height: '60px', borderRadius: '50%',
  backgroundColor: '#2d5f3f', color: '#ffffff', lineHeight: '60px',
  textAlign: 'center' as const, fontWeight: 'bold', fontSize: '14px',
}
const h1 = { fontSize: '23px', fontWeight: 'bold' as const, color: '#1a365d', margin: '0 0 18px', textAlign: 'center' as const }
const text = { fontSize: '15px', color: '#333333', lineHeight: '1.6', margin: '0 0 14px' }
const detailsBox: React.CSSProperties = {
  backgroundColor: '#f8fafc', border: '1px solid #e2e8f0',
  padding: '16px', margin: '18px 0', borderRadius: '6px',
}
const detailsTitle = { fontSize: '14px', fontWeight: 'bold' as const, color: '#1a365d', margin: '0 0 10px' }
const detailRow = { fontSize: '14px', color: '#333333', lineHeight: '1.6', margin: '0 0 4px' }
const buttonSection: React.CSSProperties = { textAlign: 'center' as const, margin: '22px 0' }
const button: React.CSSProperties = {
  backgroundColor: '#2d5f3f', color: '#ffffff', padding: '12px 28px', borderRadius: '6px',
  fontSize: '15px', fontWeight: 'bold', textDecoration: 'none', display: 'inline-block',
}
const planBox: React.CSSProperties = {
  backgroundColor: '#f0f9ff', borderLeft: '4px solid #1a365d',
  padding: '16px', margin: '18px 0', borderRadius: '4px',
}
const planTitle = { fontSize: '14px', fontWeight: 'bold' as const, color: '#1a365d', margin: '0 0 10px' }
const planRow = { fontSize: '14px', color: '#333333', lineHeight: '1.6', margin: '0 0 8px' }
const planHint = { fontSize: '12px', color: '#555555', lineHeight: '1.5', margin: '8px 0 0' }
const contactBox: React.CSSProperties = {
  backgroundColor: '#f8fafc', border: '1px solid #e2e8f0',
  padding: '16px', margin: '16px 0', borderRadius: '6px',
}
const contactTitle = { fontSize: '14px', fontWeight: 'bold' as const, color: '#1a365d', margin: '0 0 10px' }
const contactRow = { fontSize: '14px', color: '#333333', lineHeight: '1.6', margin: '0 0 4px' }
const contactLink = { color: '#2d5f3f', textDecoration: 'underline', fontWeight: 'bold' as const }
const divider = { borderColor: '#e5e5e5', margin: '24px 0 16px' }
const footerText = { fontSize: '12px', color: '#999999', textAlign: 'center' as const, margin: '0' }
