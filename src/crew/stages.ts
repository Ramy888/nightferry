import { createOmega, DurableRunController } from "@future-agi/omega-core";
import type { DurableRunStore } from "@future-agi/omega-core";
import type { Stage } from "../night/night.ts";
import { desksOf, originalOf } from "./desk.ts";
import type { CrewOptions } from "./desk.ts";
import { gate, merge, rehearse, verify } from "./hands.ts";
import { measured } from "./measure.ts";
import { MODELS } from "./models.ts";
import { REPORTER } from "./reporter.ts";
import { codeProvider, stageOf, stoppingAtFailure, toolOf } from "./station.ts";
import type { Station } from "./station.ts";
import { rewriter, scout, skeptic } from "./thinkers.ts";

export interface Crew {
  stages: Stage[];
  controller: DurableRunController;
  /** Says in the log which agents think with a model and which run code. */
  introduce(): void;
}

/** A station that has nothing to do for a migration that was safe as it was. */
function onlyForHurting(crew: CrewOptions, station: Station): Station {
  return {
    ...station,
    check: async (desk, round) => {
      const original = originalOf(crew, desk);
      if (original?.verdict !== "safe") return station.check(desk, round);
      return { state: "done", evidence: `nothing to do, the original is safe: ${measured(original)}` };
    },
  };
}

const rolesOf = (stations: readonly Station[]): string => [...new Set(stations.map(({ role }) => role))].join(", ");

export function createCrew(crew: CrewOptions, store: DurableRunStore): Crew {
  const desks = desksOf(crew);
  const later = [rewriter(crew), verify(crew), skeptic(crew), gate(crew), merge(crew)];
  const stations = [scout(crew), rehearse(crew), ...later.map((station) => onlyForHurting(crew, station))];
  const model = stoppingAtFailure(crew.model.provider);
  const { runtime } = createOmega({
    providers: [model, codeProvider],
    tools: stations.map((station) => toolOf(station, store, desks)),
    // The model is patient by itself; a second layer of retries would multiply its ten minutes.
    modelRetry: false,
  });
  return {
    stages: stations.map((station) => stageOf(station, model.id, desks)),
    controller: new DurableRunController({ runtime, store }),
    introduce: () => {
      const thinking = stations.filter(({ thinks }) => thinks);
      const coded = stations.filter(({ thinks }) => !thinks);
      crew.log("Supervisor", `${rolesOf(thinking)}, ${REPORTER} think with a language model: ${MODELS.join(", then ")}`);
      crew.log("Supervisor", `${rolesOf(coded)} run code only; no model has a say in what they measure or decide`);
    },
  };
}
