// Requested when a take ends in a tab opened on e8ffb7f, before the player
// joined the main bundle. Delete once no such tab remains open.
import { j as runtime } from "./index-CQ3KtL-B.js";

export const AudioPlayerPanel = ({ audioSrc }) =>
  runtime.jsx("audio", { className: "w-full", controls: true, src: audioSrc });
