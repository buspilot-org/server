/** Staff topics (server#286): which operators' open shifts changed between two shift loads. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { changedShiftOperators, type OpenShift } from '../../src/core/shifts.ts';

const shift = (id: string, operatorId: string, over: Partial<OpenShift> = {}): OpenShift => ({
  id, operatorId, vehicleId: `v-${id}`, deviceId: null, startedAt: new Date('2026-12-16T00:00:00Z'), plannedEndAt: null, crewKey: 'u1:driver:true', ...over,
});

describe('changedShiftOperators', () => {
  it('is empty when nothing changed', () => {
    assert.deepEqual(changedShiftOperators([shift('a', 'op1'), shift('b', 'op2')], [shift('b', 'op2'), shift('a', 'op1')]), []);
  });

  it('names the operator of a shift that started, ended, moved or changed crew or planned end', () => {
    const before = [shift('a', 'op1'), shift('b', 'op2'), shift('c', 'op3'), shift('d', 'op4')];
    const after = [
      shift('a', 'op1', { vehicleId: 'v-x' }),
      shift('c', 'op3', { crewKey: 'u1:driver:true,u2:guide:false' }),
      shift('d', 'op4', { plannedEndAt: new Date('2026-12-16T09:00:00Z') }),
      shift('e', 'op5'),
    ];
    // b ended (op2), e started (op5).
    assert.deepEqual(changedShiftOperators(before, after), ['op1', 'op2', 'op3', 'op4', 'op5']);
  });
});
