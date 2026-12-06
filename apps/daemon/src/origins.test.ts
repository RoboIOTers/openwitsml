import { describe, expect, it } from 'vitest';
import { allowedOrigin, extraOrigins, isLoopback } from './origins.js';

describe('allowed origins', () => {
  it('accepts the daemon screen, local dev servers and the Tauri shell', () => {
    expect(allowedOrigin('http://127.0.0.1:7391', '127.0.0.1:7391')).toBe(true);
    expect(allowedOrigin('http://rig-pc:7391', 'rig-pc:7391')).toBe(true);
    expect(allowedOrigin('http://localhost:5173', '127.0.0.1:7391')).toBe(true);
    expect(allowedOrigin('tauri://localhost', '127.0.0.1:7391')).toBe(true);
    expect(allowedOrigin('http://tauri.localhost', '127.0.0.1:7391')).toBe(true);
  });

  it('refuses every other web page, and requests without an origin get no CORS headers', () => {
    expect(allowedOrigin('https://evil.example', '127.0.0.1:7391')).toBe(false);
    expect(allowedOrigin('http://rig-pc:7391', '127.0.0.1:7391')).toBe(false);
    expect(allowedOrigin('http://localhost.evil.example', '127.0.0.1:7391')).toBe(false);
    expect(allowedOrigin('null', '127.0.0.1:7391')).toBe(false);
    expect(allowedOrigin(undefined, '127.0.0.1:7391')).toBe(false);
  });

  it('honours OPENWITSML_CORS_ORIGINS', () => {
    expect(extraOrigins(' https://town.example , https://noc.example ')).toEqual(['https://town.example', 'https://noc.example']);
    expect(allowedOrigin('https://town.example', 'x', extraOrigins('https://town.example'))).toBe(true);
  });

  it('knows a loopback address', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('127.9.9.9')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback(undefined)).toBe(true);
    expect(isLoopback('192.168.1.5')).toBe(false);
    expect(isLoopback('::ffff:10.0.0.2')).toBe(false);
  });
});
