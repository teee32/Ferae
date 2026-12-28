#!/usr/bin/env bash
# Source from the repository root before isolating the environment.
# Match the browser revision shipped with this checkout's locked Playwright.
if [[ -z "${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-}" ]]; then
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=$(node -p "require('playwright').chromium.executablePath()")
  export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
fi
if [[ ! -x "$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" ]]; then
  echo 'Install the locked browser with npx playwright install chromium.' >&2
  exit 2
fi
"$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" --version
