/** The one home of the released descriptor's content digest, pinned by the descriptor and release tests (a deliberate edit
 *  at every descriptor change; the platform release and the tenant admin console's catalogue carry the same digest). */
export class EnvServerDescriptorPin
{
    public static readonly Digest = 'sha256:c8e4e61dd99b1e0364ad9530d4f9c491e5ed733760109f04c042e29b06b6e4a4'
}
