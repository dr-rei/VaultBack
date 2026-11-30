import { HealthController, VaultbackHealthIndicator } from '../src/system/health.controller';

describe('VaultbackHealthIndicator', () => {
  it('reports database and encryption status', () => {
    const store = {
      db: { prepare: () => ({ get: () => ({ ok: 1 }) }) },
      databaseFilePath: () => 'data/vaultback.sqlite',
      encryptionStatus: () => ({ status: 'ok', checkedRecords: 3, checkedAt: 'now', message: 'Encryption key is valid' })
    } as any;
    const system = { capacity: () => [] } as any;
    const indicator = new VaultbackHealthIndicator(store, system);

    expect(indicator.checkDatabase('database')).toMatchObject({ database: { status: 'up' } });
    expect(indicator.checkEncryption('encryption')).toMatchObject({ encryption: { status: 'up', checkedRecords: 3 } });
  });

  it('reports critical capacity as down', () => {
    const store = { db: { prepare: () => ({ get: () => ({ ok: 1 }) }) } } as any;
    const system = { capacity: () => [{ location: 'data', usedPercent: 97 }] } as any;
    const indicator = new VaultbackHealthIndicator(store, system);

    expect(indicator.checkCapacity('capacity')).toMatchObject({ capacity: { status: 'down' } });
  });
});

describe('HealthController readiness', () => {
  it('returns status only, without component details, when ready', async () => {
    const health = { check: jest.fn().mockResolvedValue({ status: 'ok', info: { encryption: { status: 'up', checkedRecords: 3 } }, error: {}, details: { encryption: { status: 'up' } } }) };
    const controller = new HealthController(health as any, {} as any, {} as any);
    await expect(controller.readiness()).resolves.toEqual({ status: 'ok' });
  });

  it('returns 503 with status only when a check fails', async () => {
    const { ServiceUnavailableException } = jest.requireActual('@nestjs/common');
    const health = { check: jest.fn().mockRejectedValue(new ServiceUnavailableException({ status: 'error', error: { capacity: { status: 'down', locations: [{ name: 'data', usedPercent: 99 }] } } })) };
    const controller = new HealthController(health as any, {} as any, {} as any);
    const error = await controller.readiness().catch((caught: any) => caught);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.getResponse()).toEqual({ status: 'error' });
  });
});
