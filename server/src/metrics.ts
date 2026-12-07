import type { Connection } from "mongoose";

/**
 * Minimal in-process metrics in the Prometheus text format, served on
 * GET /metrics when METRICS_TOKEN is set.
 *
 * The MongoDB counters come from the driver's command monitoring, so they
 * count every write the server actually sends to the database (not what the
 * application code thinks it sends).
 */

type Labels = Record<string, string>;

const HELP: Record<string, { help: string; type: "counter" | "gauge" }> = {
  syncspace_mongo_writes_total: {
    help: "Write commands sent to MongoDB (insert, update, delete, findAndModify), by collection.",
    type: "counter"
  },
  syncspace_doc_edits_total: {
    help: "Document edits received over Socket.IO, by outcome.",
    type: "counter"
  },
  syncspace_chat_messages_total: {
    help: "Chat messages received over Socket.IO, by outcome.",
    type: "counter"
  },
  syncspace_socket_connections: {
    help: "Open Socket.IO connections.",
    type: "gauge"
  }
};

const values = new Map<string, Map<string, number>>();

function key(labels: Labels) {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}="${labels[k].replace(/["\\\n]/g, "_")}"`)
    .join(",");
}

export const metrics = {
  inc(name: keyof typeof HELP, labels: Labels = {}, by = 1) {
    const series = values.get(name) ?? new Map<string, number>();
    const k = key(labels);
    series.set(k, (series.get(k) ?? 0) + by);
    values.set(name, series);
  },

  get(name: keyof typeof HELP, labels: Labels = {}) {
    return values.get(name)?.get(key(labels)) ?? 0;
  },

  /** Prometheus text exposition format. */
  render() {
    const lines: string[] = [];
    for (const [name, meta] of Object.entries(HELP)) {
      lines.push(`# HELP ${name} ${meta.help}`, `# TYPE ${name} ${meta.type}`);
      const series = values.get(name);
      if (!series || series.size === 0) {
        if (meta.type === "gauge") lines.push(`${name} 0`);
        continue;
      }
      for (const [labels, value] of series) {
        lines.push(labels ? `${name}{${labels}} ${value}` : `${name} ${value}`);
      }
    }
    return lines.join("\n") + "\n";
  },

  /** Test helper. */
  reset() {
    values.clear();
  }
};

const WRITE_COMMANDS = new Set(["insert", "update", "delete", "findAndModify"]);

/**
 * Counts MongoDB write commands per collection. The connection must have been
 * opened with `monitorCommands: true`.
 */
export function instrumentMongo(connection: Connection) {
  connection
    .getClient()
    .on("commandStarted", (event: { commandName: string; command: Record<string, unknown> }) => {
      if (!WRITE_COMMANDS.has(event.commandName)) return;
      const collection = event.command[event.commandName];
      metrics.inc("syncspace_mongo_writes_total", {
        collection: typeof collection === "string" ? collection : "unknown",
        op: event.commandName
      });
    });
}
