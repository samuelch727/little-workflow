import { z } from "zod";
import { db } from "../../../src/app-state";
import { chatSession, currentDemoPerson, isLocalRequest } from "../../../src/demo-session";

const handler = db.feedbackHandler({
  authorize: async request => {
    const person = isLocalRequest(request) ? currentDemoPerson(request) : undefined;
    return person && !db.offline ? { userId: person.alias } : null;
  },
  resolveTrace: ({ sessionId }, { userId }) => {
    const id = z.uuid().safeParse(sessionId);
    return id.success ? { sessionId: chatSession(userId, id.data) } : null;
  },
});

export { handler as POST };
