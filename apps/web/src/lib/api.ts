// Typed Effect HttpApi client derived directly from `@cryptnote/api`.
import { CryptNoteApi } from '@cryptnote/api';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as Layer from 'effect/Layer';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomHttpApi from 'effect/reactivity/AtomHttpApi';

// Never propagate b3 / traceparent headers from the SPA.
Atom.runtime.addGlobalLayer(Layer.succeed(HttpClient.TracerPropagationEnabled, false));

export class ApiClient extends AtomHttpApi.Service<ApiClient>()('@cryptnote/web/ApiClient', {
  api: CryptNoteApi,
  httpClient: FetchHttpClient.layer,
  baseUrl: typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
}) {}
