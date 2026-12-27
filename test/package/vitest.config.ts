import { defineConfig } from 'vitest/config';

// Keep the app's jsdom setup and extension globals out of the package consumer.
export default defineConfig({ server: { ws: false }, test: { environment: 'node' } });
