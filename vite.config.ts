import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// VITE_BASE is set by the GitHub Pages workflow (e.g. /real-poker/). Defaults to '/' for Vercel/Netlify/local.
export default defineConfig({ base: process.env.VITE_BASE || '/', plugins: [react(), tailwindcss()] });
