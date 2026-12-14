import { encodePreferences, readModel } from '../../../../src/features/settings/ReviewPreferences';

describe('portable mobile preferences', () => {
  it('only exports the selected model', () => {
    expect(JSON.parse(encodePreferences('gpt-example'))).toEqual({ schema: 1, model: 'gpt-example' });
    expect(readModel(encodePreferences('gpt-example'))).toBe('gpt-example');
  });
  it('rejects extra keys and invalid models', () => {
    for (const raw of ['{}', '{"schema":1,"model":"x","cliPath":"bad"}', '{"schema":1,"model":"x y"}']) {
      expect(() => readModel(raw)).toThrow();
    }
  });
});
