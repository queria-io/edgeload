declare module "edgeload-scenario" {
  export const options: import("../protocol").Options;
  export default function run(http: import("../protocol").Http): Promise<void>;
}
