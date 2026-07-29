import ember from './ember.js';
import frost from './frost.js';
import bolt from './bolt.js';
import titan from './titan.js';

export const CHARACTERS = [ember, frost, bolt, titan];
export const BY_ID = Object.fromEntries(CHARACTERS.map((c) => [c.id, c]));
export const getChar = (id) => BY_ID[id] || CHARACTERS[0];
export default CHARACTERS;
