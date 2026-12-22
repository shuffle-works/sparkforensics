/** What the reader sees for each typed History Server failure, on the drop zone and in a compare slot. */
export const SHS_RECOVERY_MESSAGES = {
  'local-server-unavailable': 'The local server is unavailable. Start local-server mode, then try again.',
  'upstream-unreachable': 'The History Server could not be reached, or the download was interrupted. Check the address and your connection, then try again.',
  'application-not-found': 'The requested application was not found. Check the application and attempt IDs.',
  'access-or-upstream-failure': 'The History Server could not provide this event log. Check access and try again.',
  'invalid-event-log': 'The response did not contain a supported event log. Choose a local file or try another application.',
  'archive-too-large': 'This event log is over the 1 GiB download limit. Download the zip from the History Server and choose it as a local file.',
} as const;
