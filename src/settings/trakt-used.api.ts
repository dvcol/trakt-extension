import { minimalTraktApi } from '@dvcol/trakt-http-client/api/minimal';
import { users } from '@dvcol/trakt-http-client/api/users';

export const traktUsedApi = {
  ...minimalTraktApi,
  users,
};
