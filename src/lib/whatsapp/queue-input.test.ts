import { describe, expect, it } from 'vitest';
import { normalizeCampaignPhone, parseCampaignCsv } from './queue-input';

describe('campaign queue input', () => {
  it.each([
    ['0300-1234567', '+923001234567'],
    ['3001234567', '+923001234567'],
    ['00923001234567', '+923001234567'],
    ['+1 (415) 555-0123', '+14155550123'],
    ['abc03001234567', null],
    ['03123', null],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeCampaignPhone(input)).toBe(expected);
  });

  it('reads a phone header and preserves quoted template variables', () => {
    expect(
      parseCampaignCsv(
        'id,"Mobile",name,note\r\n1,03001234567,"Ali, Jr.","He said ""yes""\nOK"'
      )
    ).toEqual([
      { phone: '03001234567', variables: ['Ali, Jr.', 'He said "yes"\nOK'] },
    ]);
    expect(parseCampaignCsv('03001234567,Ali\n\n')).toEqual([
      { phone: '03001234567', variables: ['Ali'] },
    ]);
    expect(
      parseCampaignCsv('phone,name\n03001234567,"missing quote')
    ).toBeNull();
  });
});
