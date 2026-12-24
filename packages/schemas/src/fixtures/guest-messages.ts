// Realistic guest messages for the free-text personal data detector (D-268). `CLEAN` carries no
// personal data: everything the detector finds there is a false positive. `WITH_PII` lists what
// must be found in each message. Every name, number and address here is invented; card numbers
// and IBANs are the networks' and banks' published test values.

import type { PiiDetectKind } from '../pii-detect';

export const CLEAN_GUEST_MESSAGES: readonly string[] = [
  'Hi, is there anything free in Hoxton from 10 to 12 December?',
  'Can I check in early tomorrow, around 11am?',
  'What time is checkout on Sunday?',
  'The Wi-Fi in 1.02 keeps dropping. Could someone take a look?',
  'Is parking available near the Shoreditch building?',
  'We land at Heathrow at 6.40pm on 14/12/2026. How do we get to you?',
  'Is the Elizabeth line the quickest way from Paddington?',
  'Hello! Our flight is delayed, we will arrive after midnight. Is that OK?',
  'Could we have two extra towels and a hairdryer please?',
  'The shower is leaking onto the bathroom floor.',
  'Do you have a cot for a baby? We are staying 3 nights.',
  'How far is it to Victoria Station on foot?',
  'Can I leave my luggage at reception after checkout?',
  'Is breakfast included in the rate of £145 per night?',
  'We booked the Garden View studio. Does it have a balcony?',
  'Our booking reference is AA-26001. Can we extend by one night?',
  'Is there a gym or pool in the building?',
  'What is the door code for the bike store?',
  'The heating is not working in flat 4B on the 2nd floor.',
  'Thanks so much, everything was perfect!',
  'Can you recommend a restaurant near Charlotte Street?',
  'We are a group of 6. Do you have two apartments next to each other from 3 to 7 March?',
  'Will the cleaner come on Wednesday or Thursday?',
  'May we bring our dog? He is small and very quiet.',
  'Is the Victoria line running this weekend?',
  'I would like to pay the remaining balance of £320 by bank transfer.',
  'The lift on floor 3 is out of order.',
  'Can I get an invoice for my company for the stay in November?',
  'Where do I collect the keys if I arrive at 10pm?',
  'We need a taxi to St Pancras at 7am on Friday.',
  'Is there a supermarket near the Copenhagen apartment on Vesterbro?',
  'The TV remote does not work, we tried new batteries.',
  'How do I connect to the Netflix account on the TV?',
  'Hej, kan vi tjekke ind klokken 14 i stedet for 15?',
  'Do you offer airport transfers from Kastrup?',
  'Is it possible to have a late checkout at 1pm on 22 December?',
  'The apartment was great, but the street was a bit noisy at night.',
  'Can you send the house rules again? I lost the email.',
  'We will be 2 adults and 1 child, aged 4.',
  'Is smoking allowed on the terrace?',
  'Can we store our bikes inside overnight?',
  "Our train arrives at King's Cross at 9.15 on Saturday morning.",
  'Please could you check the dishwasher, it shows error E24.',
  'Do you have availability for 5 nights from 2027-01-08?',
  'Is the Hoxton Square building close to Old Street station?',
  'Grace period for checkout? We might be 15 minutes late.',
  'Hope you are well. Is the rooftop open in winter?',
  'Will there be someone at the front desk on Christmas Day?',
  'How much is a parking space per day? Around £25?',
  'We would like to book again for April next year.',
  'Room 12 has no hot water since this morning.',
  'Can I have a quiet room away from the lift?',
  'The microwave in apartment 3.04 is broken.',
  'Hi team, thanks for the quick reply yesterday.',
  'Is there a direct bus from the airport to Hoxton?',
  'Could the cleaner skip our room on Tuesday?',
  'My card was charged twice for the deposit of £200. Can you refund one?',
  'Are there any events at the Royal Albert Hall next week?',
  'Is the Albert Embankment flat available in June?',
  'Please cancel the second night, we have to leave on 11 December.',
];

export interface PiiExample {
  text: string;
  /** What must be found (kind and exact value); other findings are not counted. */
  expect: readonly { kind: PiiDetectKind; value: string }[];
}

export const PII_GUEST_MESSAGES: readonly PiiExample[] = [
  {
    text: 'Hi, my name is Sarah Okonkwo and I booked the studio for next week.',
    expect: [{ kind: 'person', value: 'Sarah Okonkwo' }],
  },
  {
    text: "Hello, it's Liam. Can we check in at 2pm?",
    expect: [{ kind: 'person', value: 'Liam' }],
  },
  {
    text: 'This is Mrs Adebayo from 2.01, the kettle stopped working.',
    expect: [{ kind: 'person', value: 'Adebayo' }],
  },
  {
    text: 'The booking is under the name of Henrik Lindqvist.',
    expect: [{ kind: 'person', value: 'Henrik Lindqvist' }],
  },
  {
    text: 'Could you tell Priya at reception that I will be late?',
    expect: [{ kind: 'person', value: 'Priya' }],
  },
  {
    text: 'Thanks for your help!\nBest wishes,\nMorgan',
    expect: [{ kind: 'person', value: 'Morgan' }],
  },
  {
    text: 'Please send the invoice to my home address: 27 Leman Street, London E1 8EP.',
    expect: [
      { kind: 'address', value: '27 Leman Street' },
      { kind: 'postcode', value: 'E1 8EP' },
    ],
  },
  {
    text: 'Our office is at Flat 3, 221B Baker Street, NW1 6XE.',
    expect: [
      { kind: 'address', value: 'Flat 3, 221B Baker Street' },
      { kind: 'postcode', value: 'NW1 6XE' },
    ],
  },
  {
    text: 'Send the keys to Vesterbrogade 12, 2. tv, 1620 København V please.',
    expect: [{ kind: 'address', value: 'Vesterbrogade 12, 2. tv, 1620 København V' }],
  },
  {
    text: 'For the registration form: date of birth 04/07/1991.',
    expect: [{ kind: 'dateOfBirth', value: '04/07/1991' }],
  },
  {
    text: 'My son was born on 12 March 2015, does he need his own bed?',
    expect: [{ kind: 'dateOfBirth', value: '12 March 2015' }],
  },
  {
    text: 'DOB: 1984-11-23, passport number 533401231.',
    expect: [
      { kind: 'dateOfBirth', value: '1984-11-23' },
      { kind: 'passport', value: '533401231' },
    ],
  },
  {
    text: 'My passport is C01X00T47 (German).',
    expect: [{ kind: 'passport', value: 'C01X00T47' }],
  },
  {
    text: 'National insurance number QQ 12 34 56 C? No sorry, it is AB 12 34 56 C.',
    expect: [{ kind: 'idNumber', value: 'AB 12 34 56 C' }],
  },
  {
    text: 'Mit CPR er 010190-1234 hvis I skal bruge det.',
    expect: [{ kind: 'idNumber', value: '010190-1234' }],
  },
  {
    text: 'Please charge the balance to 4111 1111 1111 1111, expiry 09/28.',
    expect: [{ kind: 'card', value: '4111 1111 1111 1111' }],
  },
  {
    text: 'Card 5555-5555-5555-4444 can be used for the deposit.',
    expect: [{ kind: 'card', value: '5555-5555-5555-4444' }],
  },
  {
    text: 'Please refund to GB82 WEST 1234 5698 7654 32 (Barclays).',
    expect: [{ kind: 'iban', value: 'GB82 WEST 1234 5698 7654 32' }],
  },
  {
    text: 'My Danish account is DK5000400440116243.',
    expect: [{ kind: 'iban', value: 'DK5000400440116243' }],
  },
  {
    text: 'i am sarah, we spoke on the phone yesterday',
    expect: [{ kind: 'person', value: 'sarah' }],
  },
  {
    text: 'Dr. Lena van der Berg will join us on Friday.',
    expect: [{ kind: 'person', value: 'Lena van der Berg' }],
  },
  {
    text: 'Driving licence number MORGA753116SM9IJ for the car park permit.',
    expect: [{ kind: 'idNumber', value: 'MORGA753116SM9IJ' }],
  },
  {
    text: '{"reservation":"AA-26001","guest_name":"Tom Hart","unit":"Hoxton 1.02"}',
    expect: [{ kind: 'person', value: 'Tom Hart' }],
  },
  {
    text: 'Kind regards,\nAisha Rahman',
    expect: [{ kind: 'person', value: 'Aisha Rahman' }],
  },
  {
    text: 'Me and Oliver arrive at 9, and Fatima comes later.',
    expect: [
      { kind: 'person', value: 'Oliver' },
      { kind: 'person', value: 'Fatima' },
    ],
  },
];
