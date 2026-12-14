// Offline stdio server for the adapter. Never opens a network connection.
const { createInterface } = require("node:readline");
const send = value => console.log(JSON.stringify(value));
const assistant = text => ({ info: { role: "assistant" }, parts: [{ type: "text", text }] });
const history = [assistant("OLD-ANSWER")];
const sessionId = "sess_offline";
const scenario = process.env.TRIO_FIXTURE;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  switch (method) {
    case "session/resume":
      if (scenario === "hang-resume") return;
      if (scenario === "early-exit") return process.exit(1);
      if (scenario === "wrapped") return reply({ value: { messages: history } });
      if (scenario === "minimal") return reply({});
      return reply({ messages: history });
    case "session/send":
      if (scenario === "disconnect") return process.exit(1);
      if (scenario === "rejected") return send({ id, error: { message: "authentication required" } });
      if (scenario === "hang") return;
      if (scenario === "pulses" || scenario === "unrelated") {
        const active = scenario === "pulses" ? sessionId : "sess_other";
        const timer = setInterval(() => send({method: "state.updated",
          params: {sessionId: active, reason: "progress", text: "PRIVATE-EVENT"}}), 250);
        setTimeout(() => {
          clearInterval(timer);
          send({method: "state.updated", params: {sessionId, reason: "prompt_completed"}});
        }, 1800);
        return reply({});
      }
      if (scenario === "noise") send(null);
      if (["usage-activity", "usage-model", "usage-other", "usage-stale", "usage-static"].includes(scenario)) {
        const { DatabaseSync } = require("node:sqlite");
        const dbFile = require("node:path").join(process.env.HOME, ".zcode/cli/db/db.sqlite");
        const write = (session, startedAt, completedAt) => {
          const db = new DatabaseSync(dbFile, { timeout: 500 });
          try {
            db.prepare("INSERT INTO tool_usage(session_id,started_at,completed_at) VALUES(?,?,?)")
              .run(session, startedAt, completedAt);
          } finally { db.close(); }
        };
        if (scenario === "usage-model") {
          const db = new DatabaseSync(dbFile, { timeout: 500 });
          db.prepare("INSERT INTO model_usage(session_id,started_at) VALUES(?,?)").run(sessionId, Date.now());
          setTimeout(() => db.prepare("UPDATE model_usage SET first_token_at=?").run(Date.now()), 1200);
          setTimeout(() => {
            db.prepare("UPDATE model_usage SET completed_at=?").run(Date.now());
            db.close();
          }, 2400);
        } else if (scenario === "usage-stale") {
          const old = Date.now() - 600000;
          write(sessionId, old, old);
        } else if (scenario === "usage-static") {
          write(sessionId, Date.now(), null);
        } else {
          const active = scenario === "usage-activity" ? sessionId : "sess_other";
          const timer = setInterval(() => write(active, Date.now(), null), 500);
          setTimeout(() => clearInterval(timer), 5000).unref();
        }
        setTimeout(() => send({method: "state.updated",
          params: {sessionId, reason: "prompt_completed"}}), scenario === "usage-model" ? 3600 : 5000);
        return reply({});
      }
      if (scenario === "current-usage") {
        const { DatabaseSync }=require("node:sqlite");
        const db=new DatabaseSync(require("node:path").join(process.env.HOME,".zcode/cli/db/db.sqlite"));
        db.prepare("INSERT INTO model_usage(session_id,started_at,status,model_id,input_tokens,output_tokens) VALUES(?,?,?,?,?,?)")
          .run(sessionId,Date.now(),"completed","actual-model",127,25);
        db.close();
      }
      send({ method: "state.updated", params: { sessionId: params.sessionId, reason: "prompt_completed" } });
      return reply({});
    case "session/read":
      if(scenario==="long") return reply({messages:[...history,assistant("输出".repeat(65000)+"END")]});
      return reply({ messages: ["stale", "wrapped", "minimal"].includes(scenario) ? history : [...history, assistant("NEW-ANSWER")] });
    case "session/stop":
      if (scenario === "hang") return;
      return reply({});
    case "session/close":
      if (scenario==="inherited-pipe") {
        const child=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},7000)"],{
          cwd:require("node:path").dirname(process.execPath),stdio:["ignore","ignore",2],windowsHide:true,
        });
        child.unref();
      }
      return reply({});
    default:
      return send({ id, error: { message: "unexpected method " + method } });
  }
});
