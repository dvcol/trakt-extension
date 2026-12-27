import { defineConfig } from 'vitest/config';

// Both command-line integration suites run without the app's jsdom setup or extension globals.
export default defineConfig({ server: { ws: false }, test: { environment: 'node' } });
