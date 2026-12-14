import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { RouteCard } from '../src/components/RouteCard';
import { hazardsGeoJSON } from '../src/map/overlays';
import { lRoute, refusal } from './fixtures';
import { boot, planTo } from './harness';

describe('Phase 5 on the device: no verified safe route', () => {
  it('shows "no verified safe route found" with the blocking hazards and their sources — and offers nothing to start', async () => {
    const { gps, server } = await boot();
    server.route.mockImplementationOnce(async () => refusal());
    await planTo(gps);
    await waitFor(() => screen.getByTestId('no-safe-route'));
    expect(screen.getByText('No verified safe route found')).toBeTruthy();
    expect(screen.getByText(/All 1 route the router proposed crosses a restriction/)).toBeTruthy();
    expect(screen.getAllByTestId('blocking-hazard')).toHaveLength(1);
    expect(screen.getByText(/Clearance 13′10″ \(4\.22 m\) is too low/)).toBeTruthy();
    expect(screen.getByText('Source: FHWA National Bridge Inventory (NJDOT submission) (2024-06-01)')).toBeTruthy();
    expect(screen.getByText(/always obey posted signs/i)).toBeTruthy();
    // Nothing to navigate — no rejected route "with a warning".
    expect(screen.queryByTestId('start-nav')).toBeNull();
    expect(screen.getByTestId('map-view').props.children).toBeTruthy();
    // Retry re-plans.
    await act(async () => {
      fireEvent.press(screen.getByTestId('retry-plan'));
    });
    await waitFor(() => screen.getByTestId('start-nav'));
  });

  it('a route card lists the known non-critical issues (PASS_WITH_WARNINGS)', () => {
    render(<RouteCard route={lRoute('w', 'PASS_WITH_WARNINGS')} />);
    expect(screen.getByTestId('route-status').props.children).toBe('Checked · cautions');
    expect(screen.getByText(/Tight clearance: 13′10″/)).toBeTruthy();
  });

  it('the hazards layer marks what was judged on the route', () => {
    const r = lRoute('r', 'PASS');
    const hazard = {
      id: 'h1',
      type: 'LOW_CLEARANCE' as const,
      location: { lng: 1, lat: 2 },
      applies: 'UNDER' as const,
      value: 5,
      restriction: null,
      hazmat_classes: [],
      description: 'tall bridge',
      structure: null,
      provenance: { ...refusal().rejected[0]!.safety_result.violations[0]!.source, source_kind: 'STATE_DOT' as const, retrieved_at: '2026-11-30T00:00:00Z', url: 'https://example.invalid/', rights_id: 'fhwa-nbi' },
      confidence: 'HIGH' as const,
      retired: false,
    };
    const route = { ...r, safety_result: { ...r.safety_result, hazards: [{ hazard, distance_along_route_m: 10, verdict: 'CLEAR' as const, reason: 'Clearance 16′4″' }] } };
    const fc = hazardsGeoJSON({ route, restrictions: [{ ...hazard, id: 'retired', retired: true }], traffic: [], cameras: [], facilities: [], sponsored: [] } as never);
    expect(fc.features.map((f) => f.properties)).toEqual([{ id: 'h1', type: 'LOW_CLEARANCE', resolved: true, on_route: true }]);
  });
});

describe('driver hazard reports (parked only)', () => {
  it('the report form is unavailable unless the truck is parked', async () => {
    const { gps } = await boot();
    await gps.push(0, 0, 12); // moving
    fireEvent.press(screen.getByTestId('tab-reports'));
    expect(screen.getByTestId('reports-locked')).toBeTruthy();
    expect(screen.queryByTestId('report-submit')).toBeNull();
  });

  it('files a wrong-clearance report as PARKED, converts ft/in, and lists it as waiting for review', async () => {
    const { gps, server } = await boot();
    await gps.park(-74.0, 40.7);
    fireEvent.press(screen.getByTestId('tab-reports'));
    await waitFor(() => screen.getByTestId('reports-screen'));
    fireEvent.changeText(screen.getByTestId('report-feet'), '12');
    fireEvent.changeText(screen.getByTestId('report-inches'), '2');
    fireEvent.changeText(screen.getByTestId('report-note'), 'Sign repainted');
    await act(async () => {
      fireEvent.press(screen.getByTestId('report-submit'));
    });
    expect(server.api.submitHazardReport).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'WRONG_CLEARANCE', vehicle_state: 'PARKED', observed_clearance_m: 3.708, note: 'Sign repainted', location: { lng: -74.0, lat: 40.7 } }),
    );
    expect(screen.getByTestId('report-outcome').props.children).toMatch(/don’t change routing until a reviewer verifies them/);
    await waitFor(() => screen.getByTestId('my-report-SUBMITTED'));
  });

  it('will not send a wrong-clearance report without the posted clearance', async () => {
    const { gps, server } = await boot();
    await gps.park();
    fireEvent.press(screen.getByTestId('tab-reports'));
    await waitFor(() => screen.getByTestId('reports-screen'));
    expect(screen.getByText('Enter the clearance on the sign')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-submit'));
    expect(server.api.submitHazardReport).not.toHaveBeenCalled();
  });

  it('thanks the reporter when their verified report has shipped', async () => {
    const { gps, server } = await boot();
    server.api.myHazardReports = jest.fn(async () => [
      {
        id: 'rep-9',
        account_id: 'acct-1',
        kind: 'MISSING_RESTRICTION' as const,
        location: { lng: 0, lat: 0 },
        hazard_id: null,
        route_id: null,
        maneuver_index: null,
        observed_clearance_m: 3.6,
        observed_restriction: null,
        note: '',
        status: 'SHIPPED' as const,
        created_at: '2026-11-29T12:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        review: null,
        shipped: { dataset_version: '2026-12-01.abc', shipped_at: '2026-12-01T00:00:00.000Z', record_ids: ['report-rep-9'] },
        acknowledgement: "Thank you — your report was verified and is now part of DrayVision's safety checks for every driver (data version 2026-12-01.abc).",
      },
    ]);
    await gps.park();
    fireEvent.press(screen.getByTestId('tab-reports'));
    await waitFor(() => screen.getByTestId('report-thanks'));
    expect(screen.getByTestId('my-report-SHIPPED')).toBeTruthy();
    expect(screen.getAllByText(/your report was verified and is now part of DrayVision's safety checks/).length).toBeGreaterThan(0);
  });
});
