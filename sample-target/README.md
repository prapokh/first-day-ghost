# First-Day Ghost sample target

This tiny app prints whether its onboarding secret is configured.

## Setup

```console
node --version
npm install
npm start
node --input-type=module -e "import { copyFile } from 'node:fs/promises'; await copyFile('.env.example', '.env')"
```

More setup help: https://dead.example/setup
