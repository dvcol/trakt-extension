import { defineConfig } from 'vitest/config';

// Run command-line integration suites without the app's jsdom setup or extension globals.
export default defineConfig({ server: { ws: false }, test: { environment: 'node' } });
