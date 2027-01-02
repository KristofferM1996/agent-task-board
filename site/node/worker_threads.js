// Only used while Git makes a commit, which does not happen in the browser.
export class Worker { constructor() { throw new Error('Not available in the browser'); } }
