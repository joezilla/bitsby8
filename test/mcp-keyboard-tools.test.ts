/**
 * MCP wiring for USB keyboard capture: both tools registered, and the setter
 * takes exactly the two live overrides (each nullable = inherit the default).
 */

import { createMcpServer } from '../src/mcp-server';

function toolsOf(): Record<string, any> {
  const deps: any = {
    config: { disksDir: '/tmp/disks' },
    database: {},
    driveManager: {},
    serialManager: { isOpen: () => false, getDevice: () => null, getBaudRate: () => 0 },
    terminalManager: {},
    multiClientServing: false,
    writeMaster: 'serial',
  };
  return (createMcpServer(deps) as any)._registeredTools;
}

describe('MCP keyboard capture tools', () => {
  test('both tools are registered', () => {
    const names = Object.keys(toolsOf());
    expect(names).toContain('get_keyboard_capture');
    expect(names).toContain('set_keyboard_capture');
  });

  test('set_keyboard_capture takes the two nullable overrides', () => {
    const shape = toolsOf()['set_keyboard_capture'].inputSchema.shape;
    expect(Object.keys(shape).sort()).toEqual(['keyboardCaptureDevice', 'keyboardCaptureEnabled']);
    expect(shape.keyboardCaptureEnabled.safeParse(null).success).toBe(true);
    expect(shape.keyboardCaptureDevice.safeParse(null).success).toBe(true);
  });
});
