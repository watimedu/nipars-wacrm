import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizePhone } from './phone-utils'
import { getT } from '@/lib/i18n/translate'
import { loadRecipientReachability, RECIPIENT_PREFLIGHT_MESSAGES } from './recipient-preflight'

const t = getT('LibErrors')

export interface SendabilityResult {
  sendable: boolean
  reason?: 'revoked_consent' | 'excluded' | 'undeliverable' | 'unverified' | 'not_found' | 'lookup_failed'
  message?: string
}

/**
 * Checks if a contact is eligible to receive a WhatsApp message.
 * This is the "Quality Guard" that keeps Meta quality high by preventing
 * sends to people who opted out or have bad numbers.
 */
export async function checkContactSendability(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<SendabilityResult> {
  const { data: contact, error } = await db
    .from('contacts')
    .select('id, phone, consent_status, phone_normalized')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle()

  if (error || !contact) {
    return { sendable: false, reason: 'not_found', message: t('send.contactNotFound') }
  }

  // 1. Check Consent
  if (contact.consent_status === 'revoked') {
    return {
      sendable: false,
      reason: 'revoked_consent',
      message: 'Contact has revoked consent.',
    }
  }

  // 2. Check Exclusions (STOP list)
  const phoneKey = contact.phone_normalized || normalizePhone(contact.phone)
  if (phoneKey) {
    const { data: exclusion, error: exclusionError } = await db
      .from('contact_exclusions')
      .select('id')
      .eq('account_id', accountId)
      .eq('phone_normalized', phoneKey)
      .maybeSingle()

    if (exclusionError) {
      return { sendable: false, reason: 'lookup_failed', message: 'Could not verify the contact’s WhatsApp opt-out status.' }
    }

    if (exclusion) {
      return {
        sendable: false,
        reason: 'excluded',
        message: 'Contact is on the exclusion list (opted out).',
      }
    }
  }

  try {
    const evidence = await loadRecipientReachability(db, accountId, [contactId])
    const status = evidence.get(contactId) ?? 'unverified'
    return status === 'verified'
      ? { sendable: true }
      : { sendable: false, reason: status, message: RECIPIENT_PREFLIGHT_MESSAGES[status] }
  } catch {
    return { sendable: false, reason: 'lookup_failed', message: 'Could not verify the contact’s WhatsApp delivery history.' }
  }
}

/**
 * Assert that a contact is sendable, or throw an error.
 * Used in send pipelines to abort early.
 */
export async function assertContactSendable(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<void> {
  const result = await checkContactSendability(db, accountId, contactId)
  if (!result.sendable) {
    throw new Error(result.message || 'Contact is not eligible for messaging.')
  }
}
