import { atom, Button, Heading, plugin, read, Row, set, Stack, Text } from 'orca'
import type { ChatReadResult } from './protocol'

const result = atom<ChatReadResult | null>(null)
const busy = atom(false)

async function readChat(): Promise<void> {
  set(busy, true)
  try {
    set(result, await plugin.request('chat.read'))
  } catch (e) {
    set(result, { ok: false, error: e instanceof Error ? e.message : String(e) })
  } finally {
    set(busy, false)
  }
}

export default function Panel() {
  const r = read(result)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Chat Blocks</Heading>
        <Button onPress={readChat} disabled={read(busy)}>
          Read current chat
        </Button>
      </Row>
      {r === null ? (
        <Text muted size="xs">Press the button to read the JSONL of the focused workspace's newest Claude session.</Text>
      ) : !r.ok ? (
        <Stack gap="xs">
          <Text>Error: {r.error}</Text>
          {r.workspaceId ? <Text size="xs">workspace: {r.workspaceId}</Text> : null}
          {r.sessionId ? <Text size="xs">session: {r.sessionId}</Text> : null}
          {(r.sessionsSeen ?? []).map((s) => (
            <Text size="xs">
              {s.agent} {s.sessionId} ws={String(s.workspaceId)} {s.title}
            </Text>
          ))}
        </Stack>
      ) : (
        <Stack gap="xs">
          <Text size="xs">workspace: {r.workspaceName}</Text>
          <Text size="xs">session: {r.sessionId} ({r.sessionTitle})</Text>
          <Text size="xs">file: {r.path}</Text>
          <Text size="xs">
            {r.bytes} bytes, {r.lines} lines, {r.badLines} unparsed, {r.assistantMessages} assistant entries, {r.blocks?.length ?? 0} shell blocks (last 20)
          </Text>
          {(r.blocks ?? []).map((b) => (
            <Stack gap="xs">
              <Text size="xs" muted>
                {b.lang} {b.uuid}:{b.index}
              </Text>
              <Text size="xs">{b.text}</Text>
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  )
}
