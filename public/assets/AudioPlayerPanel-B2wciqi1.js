// Requested when a take ends in a tab opened on 4022bd6, before the player
// joined the main bundle. Delete once no such tab remains open.
import { j as runtime } from "./index-BrGvcJMR.js";

export const AudioPlayerPanel = ({ audioSrc }) =>
  runtime.jsx("audio", { className: "w-full", controls: true, src: audioSrc });
