/**
 * MCP wiring for the Jev advisory-AI surface: the two session-postmortem tools
 * and the `advisory` opt-in on `validate_machine_profile`.
 *
 * What these lock down is mostly *wording*, and deliberately so. These tools hand
 * a model another model's judgment, which is exactly the setup where a reader
 * mistakes an opinion for a measurement. The descriptions have to say that the
 * outcome is a judgment, that a missing postmortem is not an all-clear, and that
 * a truncated transcript means a boot verdict was reached without the boot output.
 * Nothing else in the stack can make an agent read the result correctly.
 */

import { createMcpServer } from '../src/mcp-server';

function fakeDeps(): any {
  return {
    config: { disksDir: '/tmp/disks' },
    database: {},
    driveManager: {},
    serialManager: { isOpen: () => false, getDevice: () => null, getBaudRate: () => 0 },
    terminalManager: {},
    multiClientServing: false,
    writeMaster: 'serial',
  };
}

function toolsOf(): Record<string, any> {
  return (createMcpServer(fakeDeps()) as any)._registeredTools;
}

describe('MCP Jev tools', () => {
  test('both postmortem tools are registered', () => {
    const names = Object.keys(toolsOf());
    expect(names).toContain('get_instance_postmortem');
    expect(names).toContain('analyze_instance_session');
  });

  test('get_instance_postmortem takes an instance id and an `all` switch', () => {
    const shape = toolsOf()['get_instance_postmortem'].inputSchema.shape;
    expect(Object.keys(shape).sort()).toEqual(['all', 'id']);
    expect(shape.all.isOptional()).toBe(true);
  });

  test('get_instance_postmortem states that a missing result is not an all-clear', () => {
    const { description } = toolsOf()['get_instance_postmortem'];
    expect(description).toMatch(/judgment, not an observation/i);
    expect(description).toMatch(/never means the session was fine/i);
    // The truncation caveat is the one a model is most likely to need.
    expect(description).toMatch(/without the boot output/i);
  });

  test('analyze_instance_session documents the gate and the transient carve-out', () => {
    const tool = toolsOf()['analyze_instance_session'];
    expect(Object.keys(tool.inputSchema.shape).sort()).toEqual(['id', 'persist']);
    expect(tool.inputSchema.shape.persist.isOptional()).toBe(true);
    expect(tool.description).toMatch(/jevPostmortem/);
    expect(tool.description).toMatch(/JEV_UNAVAILABLE/);
    expect(tool.description).toMatch(/persisted:false/);
    // It runs automatically on stop, so the tool should discourage redundant calls.
    expect(tool.description).toMatch(/automatically when an instance stops/i);
  });

  test('validate_machine_profile gains an opt-in advisory flag that cannot affect ok', () => {
    const tool = toolsOf()['validate_machine_profile'];
    const shape = tool.inputSchema.shape;
    expect(Object.keys(shape).sort()).toEqual(['advisory', 'cards', 'id', 'memory']);
    expect(shape.advisory.isOptional()).toBe(true);
    expect(shape.advisory.safeParse(true).success).toBe(true);
    expect(shape.advisory.safeParse('yes').success).toBe(false);
    expect(shape.advisory.description).toMatch(/never affects ok/i);
  });

  test('postmortem tools error cleanly against a daemon with no instances', async () => {
    const tools = toolsOf();
    const res = await tools['analyze_instance_session'].handler({ id: 'nope' }, {} as any);
    expect(res.isError).toBe(true);
    expect(typeof res.content[0].text).toBe('string');
  });
});
