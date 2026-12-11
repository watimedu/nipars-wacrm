import type { SupabaseClient } from '@supabase/supabase-js'
import { UNDELIVERABLE_CODE } from './meta-error-explain'
import { normalizePhone } from './phone-utils'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

export interface SendabilityResult {
  sendable: boolean
  reason?: 'revoked_consent' | 'excluded' | 'undeliverable' | 'not_found' | 'lookup_failed'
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

  // 3. Check for recent undeliverable errors (Meta code 131026)
  // We check the last message status to see if it failed with 131026.
  const { data: conversation, error: conversationError } = await db.from('conversations')
    .select('id')
    .eq('contact_id', contactId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (conversationError) {
    return { sendable: false, reason: 'lookup_failed', message: 'Could not verify the contact’s WhatsApp delivery history.' }
  }
  if (!conversation) return { sendable: true }

  const { data: lastFailed, error: historyError } = await db
    .from('messages')
    .select('error_code')
    .eq('conversation_id', conversation.id)
    .eq('status', 'failed')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (historyError) {
    return { sendable: false, reason: 'lookup_failed', message: 'Could not verify the contact’s WhatsApp delivery history.' }
  }

  if (lastFailed?.error_code === UNDELIVERABLE_CODE) {
    return {
      sendable: false,
      reason: 'undeliverable',
      message: 'Contact number is marked as undeliverable by Meta.',
    }
  }

  return { sendable: true }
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
