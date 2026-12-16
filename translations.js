import Gettext from 'gettext';
const Domain = Gettext.domain('kancil');
export const _ = Domain.gettext.bind(Domain);
