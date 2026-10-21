import { parseSearch } from './patients.service';

describe('patient search parsing', () => {
  it.each([
    ['(555) 010-2030', { phone: '(555) 010-2030', names: [] }],
    ['+1 555 010 2030', { phone: '+1 555 010 2030', names: [] }],
    ['Smith 555.010.2030', { phone: '555.010.2030', names: ['Smith'] }],
    ['smi 4/9/1985', { dob: '1985-04-09', names: ['smi'] }],
    ['ana@example.com', { email: 'ana@example.com', names: [] }],
    ['pat-1792570941884-12@test.dev', { email: 'pat-1792570941884-12@test.dev', names: [] }],
    ['Mary Jo', { names: ['Mary', 'Jo'] }],
    ['100% sure', { names: ['100', 'sure'] }],
  ])('%s', (q, expected) => {
    expect(parseSearch(q)).toEqual(expected);
  });
});
