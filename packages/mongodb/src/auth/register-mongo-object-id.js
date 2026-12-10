import mongoose from 'mongoose';
import { registerObjectIdType } from '@simtlix/simfinity-core/internal/object-id';

const { toHexString } = mongoose.Types.ObjectId.prototype;

// bson 7 (Mongoose 9) reads an instance without its own state as the zero ObjectId instead of
// throwing, as bson 6 did. A constructed ObjectId always holds own state, so a bare
// prototype instance is not an identifier on either version.
registerObjectIdType(
  mongoose.Types.ObjectId,
  function stateHexString() {
    if (Reflect.ownKeys(this).length === 0) throw new TypeError('ObjectId instance without state');
    return toHexString.call(this);
  },
);
