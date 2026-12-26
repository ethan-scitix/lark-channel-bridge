#!/usr/bin/env node
if (process.argv[2] === 'shared') await import('../dist/shared.js');
else await import('../dist/cli.js');
