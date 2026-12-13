import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { teamChatTag, type TeamChatMessage } from "./agent-team-contract";

export interface TeamChatRoom {
  projectId: string;
  leadId: string;
  teamId: string;
  name: string;
}

type NewMessage = Pick<TeamChatMessage, "author" | "kind" | "text" | "threadId"> & {
  recipient?: string;
  source?: string;
};

export function createTeamChat(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`
    CREATE TABLE team_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      threadId TEXT NOT NULL,
      recipient TEXT,
      time TEXT NOT NULL,
      source TEXT,
      UNIQUE (project_id, lead_id, team_id, source)
    );
    CREATE INDEX team_chat_history ON team_chat_messages(project_id, lead_id, team_id, id DESC);
    CREATE INDEX team_chat_cleanup ON team_chat_messages(lead_id);
  `]);
  const insert = db.prepare(`
    INSERT INTO team_chat_messages
      (project_id, lead_id, team_id, author, kind, text, threadId, recipient, time, source)
    VALUES
      (@projectId, @leadId, @teamId, @author, @kind, @text, @threadId, @recipient, @time, @source)
    ON CONFLICT(project_id, lead_id, team_id, source) DO NOTHING
  `);
  const page = db.prepare<unknown[], TeamChatMessage>(`
    SELECT id, author, kind, text, threadId, recipient, time
    FROM team_chat_messages
    WHERE project_id = ? AND lead_id = ? AND team_id = ? AND id < ?
    ORDER BY id DESC LIMIT ?
  `);
  const message = db.prepare<unknown[], TeamChatMessage>(`
    SELECT id, author, kind, text, threadId, recipient, time
    FROM team_chat_messages
    WHERE project_id = ? AND lead_id = ? AND team_id = ? AND id = ?
  `);
  const remove = db.prepare("DELETE FROM team_chat_messages WHERE lead_id = ?");

  return {
    add(room: TeamChatRoom, entry: NewMessage) {
      const result = insert.run({
        ...room, ...entry, recipient: entry.recipient ?? null, source: entry.source ?? null,
        time: new Date().toISOString(),
      });
      if (result.changes > 0) bb.rpc.experimental_invalidate([teamChatTag(room.projectId)]);
    },
    read(room: TeamChatRoom, { before = Number.MAX_SAFE_INTEGER, limit = 30 } = {}) {
      const rows = page.all(room.projectId, room.leadId, room.teamId, before, limit + 1);
      const messages = rows.slice(0, limit).reverse();
      return {
        name: room.name, teamId: room.teamId, threadId: room.leadId, messages,
        nextBefore: rows.length > limit ? messages[0].id : null,
      };
    },
    get(room: TeamChatRoom, id: number) {
      return message.get(room.projectId, room.leadId, room.teamId, id);
    },
    delete(threadId: string) {
      remove.run(threadId);
    },
  };
}
