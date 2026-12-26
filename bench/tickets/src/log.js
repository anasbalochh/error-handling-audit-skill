const write = (level) => (message, details) => process.stderr.write(`${JSON.stringify({ level, message, details: details instanceof Error ? details.message : details })}\n`)

export const log = { info: write('info'), warn: write('warn'), error: write('error') }
