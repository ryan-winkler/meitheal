export function installationMode(): "ha" | "local" | "standalone"
export function standaloneOrigin(): string
export function providerOnly(): boolean
export function configuredProvider(): { issuer: string, clientId: string, label: string } | null
