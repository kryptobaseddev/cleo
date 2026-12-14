import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CircuitBreaker,
  CircuitBreakerError,
  CircuitBreakerRegistry,
} from '../src/circuit-breaker/index.js';

describe('CircuitBreaker', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('forceOpen()', () => {
    it('rejects subsequent execute() calls without invoking fn when no prior failure occurred', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({ name: 'api', resetTimeout: 30_000 });

      breaker.forceOpen();
      expect(breaker.getState()).toBe('OPEN');

      const fn = vi.fn(async () => 'ok');
      await expect(breaker.execute(fn)).rejects.toThrow(CircuitBreakerError);
      expect(fn).not.toHaveBeenCalled();
      expect(breaker.getState()).toBe('OPEN');
      expect(breaker.getMetrics().lastFailureTime).toBeUndefined();

      breaker.forceClose();
    });

    it('rejects execute() even when a previous failure is older than resetTimeout', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'stale-failure',
        failureThreshold: 1,
        resetTimeout: 1_000,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('old boom');
        }),
      ).rejects.toThrow('old boom');

      // Recover and advance well past the old failure timestamp.
      breaker.forceClose();
      vi.advanceTimersByTime(60_000);

      breaker.forceOpen();
      expect(breaker.getState()).toBe('OPEN');

      const fn = vi.fn(async () => 'should-not-run');
      await expect(breaker.execute(fn)).rejects.toThrow("Circuit breaker 'stale-failure' is OPEN");
      expect(fn).not.toHaveBeenCalled();
      expect(breaker.getState()).toBe('OPEN');

      breaker.forceClose();
    });

    it('transitions to HALF_OPEN once resetTimeout elapses from forceOpen()', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'timed-open',
        resetTimeout: 5_000,
        successThreshold: 1,
      });

      breaker.forceOpen();
      await expect(breaker.execute(async () => 'blocked')).rejects.toThrow(CircuitBreakerError);

      vi.advanceTimersByTime(4_999);
      expect(breaker.getState()).toBe('OPEN');

      vi.advanceTimersByTime(1);
      expect(breaker.getState()).toBe('HALF_OPEN');

      const result = await breaker.execute(async () => 'recovered');
      expect(result).toBe('recovered');
      expect(breaker.getState()).toBe('CLOSED');
    });

    it('cancels the pending reset timer when forceClose() is called', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({ name: 'close-cancels', resetTimeout: 5_000 });

      breaker.forceOpen();
      breaker.forceClose();
      expect(breaker.getState()).toBe('CLOSED');

      vi.advanceTimersByTime(10_000);
      expect(breaker.getState()).toBe('CLOSED');
      await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok');
    });

    it('refreshes the open timeout window when called again while already OPEN', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({ name: 'extend-open', resetTimeout: 5_000 });

      breaker.forceOpen();
      vi.advanceTimersByTime(4_000);
      breaker.forceOpen();

      vi.advanceTimersByTime(2_000);
      expect(breaker.getState()).toBe('OPEN');
      await expect(breaker.execute(async () => 'blocked')).rejects.toThrow(CircuitBreakerError);

      vi.advanceTimersByTime(3_000);
      expect(breaker.getState()).toBe('HALF_OPEN');

      breaker.forceClose();
    });
  });

  describe('resetTimeout: 0 and explicit zero thresholds', () => {
    it('allows an immediate HALF_OPEN probe when resetTimeout is 0 (not 30000)', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'zero-timeout',
        failureThreshold: 1,
        resetTimeout: 0,
        successThreshold: 1,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(breaker.getState()).toBe('OPEN');

      const result = await breaker.execute(async () => 'probe succeeded');
      expect(result).toBe('probe succeeded');
      expect(breaker.getState()).toBe('CLOSED');
    });

    it('transitions to HALF_OPEN on timer tick when resetTimeout is 0', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'zero-timeout-timer',
        failureThreshold: 1,
        resetTimeout: 0,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(breaker.getState()).toBe('OPEN');

      vi.advanceTimersByTime(1);
      expect(breaker.getState()).toBe('HALF_OPEN');

      breaker.forceClose();
    });

    it('falls back to 30000ms when resetTimeout is undefined', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'default-timeout',
        failureThreshold: 1,
        resetTimeout: undefined,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      vi.advanceTimersByTime(29_999);
      expect(breaker.getState()).toBe('OPEN');

      vi.advanceTimersByTime(1);
      expect(breaker.getState()).toBe('HALF_OPEN');

      breaker.forceClose();
    });

    it('respects explicit halfOpenMaxCalls: 0 instead of falling back to 3', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'zero-half-open-calls',
        failureThreshold: 1,
        resetTimeout: 0,
        halfOpenMaxCalls: 0,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      await expect(breaker.execute(async () => 'blocked')).rejects.toThrow(
        "Circuit breaker 'zero-half-open-calls' is HALF_OPEN (max calls reached)",
      );

      breaker.forceClose();
    });
  });

  describe('state transitions and registry', () => {
    it('trips OPEN after failureThreshold failures and recovers after successThreshold HALF_OPEN successes', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'lifecycle',
        failureThreshold: 2,
        resetTimeout: 1_000,
        successThreshold: 2,
        halfOpenMaxCalls: 3,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('fail-1');
        }),
      ).rejects.toThrow('fail-1');
      expect(breaker.getState()).toBe('CLOSED');

      await expect(
        breaker.execute(async () => {
          throw new Error('fail-2');
        }),
      ).rejects.toThrow('fail-2');
      expect(breaker.getState()).toBe('OPEN');

      await expect(breaker.execute(async () => 'rejected')).rejects.toThrow(CircuitBreakerError);

      vi.advanceTimersByTime(1_000);
      expect(breaker.getState()).toBe('HALF_OPEN');

      await expect(breaker.execute(async () => 'ok-1')).resolves.toBe('ok-1');
      expect(breaker.getState()).toBe('HALF_OPEN');

      await expect(breaker.execute(async () => 'ok-2')).resolves.toBe('ok-2');
      expect(breaker.getState()).toBe('CLOSED');
    });

    it('re-opens when a HALF_OPEN probe fails', async () => {
      vi.useFakeTimers();
      const breaker = new CircuitBreaker({
        name: 'reopen',
        failureThreshold: 1,
        resetTimeout: 1_000,
      });

      await expect(
        breaker.execute(async () => {
          throw new Error('fail-1');
        }),
      ).rejects.toThrow('fail-1');

      vi.advanceTimersByTime(1_000);
      expect(breaker.getState()).toBe('HALF_OPEN');

      await expect(
        breaker.execute(async () => {
          throw new Error('probe-fail');
        }),
      ).rejects.toThrow('probe-fail');
      expect(breaker.getState()).toBe('OPEN');

      breaker.forceClose();
    });

    it('manages named breakers via CircuitBreakerRegistry', () => {
      const registry = new CircuitBreakerRegistry();
      const a = registry.add('svc-a', { failureThreshold: 3 });
      expect(registry.get('svc-a')).toBe(a);
      expect(registry.getOrCreate('svc-a', { failureThreshold: 99 })).toBe(a);

      a.forceOpen();
      expect(registry.getAllMetrics()['svc-a']?.state).toBe('OPEN');

      registry.resetAll();
      expect(a.getState()).toBe('CLOSED');
    });
  });
});
