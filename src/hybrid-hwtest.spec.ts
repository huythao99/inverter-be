import {
  hwtVerdict,
  hwtPinChecks,
  hybridHwtestView,
  stmSupportsHwtest,
  espSupportsHwtest,
} from './constants/hybrid-hwtest';
import { buildAuditSummary } from './services/audit-log.service';

describe('hybrid hardware test (STM32 5.4.41)', () => {
  it('firmware gates', () => {
    expect(stmSupportsHwtest('5.4.41')).toBe(true);
    expect(stmSupportsHwtest('5.4.40-1m')).toBe(false);
    expect(stmSupportsHwtest('5.4.41-1m')).toBe(true);
    expect(stmSupportsHwtest(null)).toBeNull();
    expect(espSupportsHwtest('1.3.14')).toBe(true);
    expect(espSupportsHwtest('1.3.12')).toBe(false);
    expect(espSupportsHwtest(undefined)).toBe(false);
  });

  it('verdict from the protocol table', () => {
    expect(hwtVerdict({ ST: 'RUN' })).toBeNull();
    expect(hwtVerdict({ ST: 'NONE' })).toBeNull();
    expect(hwtVerdict({ ST: 'DONE', VO: '98', VX: '100' })?.level).toBe('ok');
    const lean = hwtVerdict({ ST: 'DONE', VO: '74', VX: '100' });
    expect(lean?.level).toBe('warn');
    expect(lean?.text).toContain('tỉ số biến áp');
    expect(hwtVerdict({ ST: 'DONE', VO: '40', VX: '100' })?.level).toBe('bad');
    expect(hwtVerdict({ ST: 'LOW', VO: '31.4', VX: '60.2' })?.text).toContain(
      '31.4 / 60.2 V',
    );
    expect(hwtVerdict({ ST: 'FAULT', F: '1' })?.text).toContain('MOSFET ngắn');
    expect(hwtVerdict({ ST: 'FAULT', F: '5' })?.text).toContain('Bão hoà');
    expect(hwtVerdict({ ST: 'VBAT' })?.level).toBe('warn');
    expect(hwtVerdict({ ST: 'REFUSED' })?.text).toContain('thử lại');
  });

  it('ADC pin checks (AC channels ~1650 mV)', () => {
    const p = hwtPinChecks({ MVO: '1650', MVG: '3290', MII: '4', MIG: '1648' });
    expect(p.map((x) => [x.key, x.ok])).toEqual([
      ['MVO', true],
      ['MVG', false],
      ['MII', false],
      ['MIG', true],
    ]);
  });

  it('view: running, nak after request, unsupported', () => {
    const now = Date.parse('2026-12-16T10:00:10Z');
    const base = {
      status: 'online',
      info: { FW: '5.4.41' },
      tlm: { SRC: 'ESP', ST: 'STOP', IST: 'HWTEST' },
      tlmAt: new Date(now - 1000),
    };
    const v = hybridHwtestView(
      { ...base, hwt: { ST: 'RUN' }, hwtAt: new Date(now - 1000) },
      '1.3.14',
      now,
    );
    expect(v.running).toBe(true);
    expect(v.verdict).toBeNull();
    expect(v.espSupported).toBe(true);

    const nak = hybridHwtestView(
      {
        ...base,
        tlm: { SRC: 'ESP', ST: 'RUN', IST: 'GRID' },
        hwtRequestAt: new Date(now - 5000),
        lastNak: { of: 'CMD', err: 'VBAT', at: new Date(now - 2000) },
      },
      '1.3.14',
      now,
    );
    expect(nak.running).toBe(false);
    expect(nak.nak?.text).toContain('Áp pin');

    const old = hybridHwtestView(
      {
        ...base,
        hwtRequestAt: new Date(now - 1000),
        lastNak: { of: 'CMD', err: 'VBAT', at: new Date(now - 2000) },
      },
      '1.3.12',
      now,
    );
    expect(old.nak).toBeNull();
    expect(old.espSupported).toBe(false);

    const unsup = hybridHwtestView(
      { ...base, info: { FW: '5.4.50' }, hwtUnsupportedFw: '5.4.50' },
      '1.3.14',
      now,
    );
    expect(unsup.stmSupported).toBe(false);
  });

  it('audit summary', () => {
    const s = (after: string) =>
      buildAuditSummary({
        kind: 'hybrid',
        action: 'command',
        before: null,
        after,
      });
    expect(s('HWTEST 100')).toBe('Kiểm thử phần cứng (phát 100 V)');
    expect(s('HWTEST 0')).toBe('Dừng kiểm thử phần cứng');
  });
});
