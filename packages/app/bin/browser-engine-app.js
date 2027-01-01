#!/usr/bin/env node
import { runApp } from "../dist/launch.js";

process.exitCode = await runApp({ argv: process.argv.slice(2) });
