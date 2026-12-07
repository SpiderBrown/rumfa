-- Message ticks, like a chat app: the sender sees ✓ (saved), ✓✓ (reached the other person's app: their list of chats
-- loaded it) and blue ✓✓ (they opened the chat). Read was already kept per person and chat; delivered is new.
alter table public.channel_reads add column if not exists last_delivered_at timestamptz;
-- someone whose app has loaded a chat but who hasn't opened it has a delivered time and no read time yet
alter table public.channel_reads alter column last_read_at drop not null;
